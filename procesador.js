// AudioWorklet de Producción MIDI TSPM: instancia nucleo.wasm (el núcleo C++, nucleo/include/pm/motor.hpp) y calcula el
// proyecto en bloques de 128 muestras (el motor trabaja en trozos de 64 alineados: suena igual que el render).
//
// Mensajes que recibe (src/motor/wasm/motor_wasm.ts):
//   {tipo:"proyecto", bytes:Uint8Array (JSON en UTF-8), cambio}   cambio = otro dueño: primero baja lo que sonaba
//   {tipo:"param", pista, clave, valor} · {tipo:"nota", pista, tono, velocidad, encendida}
//   {tipo:"tocar", desde, bucle, metronomo, precuenta, orden} · {tipo:"parar"} · {tipo:"silenciar"}
//   {tipo:"muestra", nombre:Uint8Array, canales:[Float32Array…], fs}
// Mensajes que envía: {tipo:"listo"} · {tipo:"estado", pulso, tiempo, reproduciendo, orden} · {tipo:"medidores", maestro,
//   lufs, pistas:Float32Array} · {tipo:"datos", canales:[Float32Array]} (2048 muestras de la salida, cada 1024) · {tipo:"error"}
//
// Fundidos sin clic (como la plataforma de Audio Digital): al empezar, la salida sube con una rampa de coseno alzado de
// 5 ms; parar, silenciar, volver a tocar desde el principio o cambiar de dueño bajan primero en 15 ms (los mensajes que
// llegan mientras tanto esperan en orden) y luego la salida vuelve a subir, para que el teclado en vivo siga sonando.
// AudioWorkletGlobalScope no tiene TextEncoder: el hilo principal manda los textos ya codificados (las claves de las
// perillas son ASCII y se copian byte a byte).
const VENTANA = 2048, CADA = 1024;
const T_SUBE = 0.005, T_BAJA = 0.015;   // s
const IMPORTES = { wasi_snapshot_preview1: { fd_close: () => 0, fd_seek: () => 0, fd_write: () => 0 } };

class ProcesadorPM extends AudioWorkletProcessor {
  constructor(opciones) {
    super();
    this.listo = false;
    this.cola = [];
    this.pendiente = [];      // mensajes que esperan a que la salida termine de bajar
    this.nivel = 0;           // posición en la rampa: 0 = callado, 1 = sonando
    this.objetivo = 1;
    this.anillo = new Float32Array(VENTANA);
    this.pos = 0;
    this.desde = 0;
    this.orden = 0;           // número de la última orden «tocar» aplicada (el hilo principal ignora estados viejos)
    this.port.onmessage = (e) => (this.listo ? this.recibir(e.data) : this.cola.push(e.data));
    WebAssembly.instantiate(opciones.processorOptions.wasm, IMPORTES).then(({ instance }) => {
      this.ex = instance.exports;
      this.ex._initialize();
      this.h = this.ex.pm_motor_crear(sampleRate);
      this.listo = true;
      this.port.postMessage({ tipo: "listo" });
      for (const m of this.cola) this.recibir(m);
      this.cola = [];
    }).catch((e) => this.port.postMessage({ tipo: "error", texto: String(e) }));
  }

  /** ¿Este mensaje necesita que la salida baje antes? */
  necesitaFundido(m) {
    if (this.nivel <= 0) return false;
    if (m.tipo === "parar" || m.tipo === "silenciar") return true;
    if (m.tipo === "proyecto") return !!m.cambio;
    if (m.tipo === "tocar") return this.ex.pm_motor_reproduciendo(this.h) === 1;
    return false;
  }

  recibir(m) {
    if (this.pendiente.length || this.necesitaFundido(m)) {
      this.pendiente.push(m);
      this.objetivo = 0;
      return;
    }
    this.aplicar(m);
  }

  bytes(b) {
    const p = this.ex.pm_reservar(b.length + 1);
    const mem = new Uint8Array(this.ex.memory.buffer, p, b.length + 1);
    mem.set(b);
    mem[b.length] = 0;
    return p;
  }
  ascii(s) {
    const p = this.ex.pm_reservar(s.length + 1);
    const mem = new Uint8Array(this.ex.memory.buffer, p, s.length + 1);
    for (let i = 0; i < s.length; i++) mem[i] = s.charCodeAt(i) & 127;
    mem[s.length] = 0;
    return p;
  }
  flotantes(x) {
    if (!x) return 0;
    const p = this.ex.pm_reservar(x.length * 4);
    new Float32Array(this.ex.memory.buffer, p, x.length).set(x);
    return p;
  }

  aplicar(m) {
    const ex = this.ex, h = this.h;
    switch (m.tipo) {
      case "proyecto": {
        if (m.cambio) ex.pm_motor_silenciar(h);
        const p = this.bytes(m.bytes);
        const ok = ex.pm_motor_cargar(h, p, m.bytes.length);
        ex.pm_liberar(p);
        if (!ok) this.port.postMessage({ tipo: "error", texto: "el núcleo no aceptó el proyecto" });
        break;
      }
      case "param": {
        const p = this.ascii(m.clave);
        ex.pm_motor_param(h, m.pista, p, m.clave.length, m.valor);
        ex.pm_liberar(p);
        break;
      }
      case "nota": ex.pm_motor_nota(h, m.pista, m.tono, m.velocidad, m.encendida ? 1 : 0); break;
      case "tocar":
        ex.pm_motor_silenciar(h);
        ex.pm_motor_tocar(h, m.desde, m.bucle ? 1 : 0, m.metronomo ? 1 : 0, m.precuenta);
        this.orden = m.orden ?? 0;
        break;
      case "parar": ex.pm_motor_parar(h); ex.pm_motor_silenciar(h); break;
      case "silenciar": ex.pm_motor_silenciar(h); break;
      case "muestra": {
        const pn = this.bytes(m.nombre), pl = this.flotantes(m.canales[0]), pr = this.flotantes(m.canales[1]);
        ex.pm_motor_muestra(h, pn, m.nombre.length, pl, pr, m.canales[0].length, m.fs);
        ex.pm_liberar(pn); ex.pm_liberar(pl); if (pr) ex.pm_liberar(pr);
        break;
      }
    }
  }

  process(_entradas, salidas) {
    const out = salidas[0];
    const n = out[0].length;
    if (!this.listo) { for (const c of out) c.fill(0); return true; }
    // la salida terminó de bajar: entran los mensajes que esperaban y la salida vuelve a subir
    if (this.pendiente.length && this.nivel <= 0) {
      const lista = this.pendiente;
      this.pendiente = [];
      for (const m of lista) this.aplicar(m);
      this.objetivo = 1;
    }
    const ex = this.ex;
    ex.pm_motor_procesar(this.h, n);
    const mem = ex.memory.buffer;   // se vuelve a leer: la memoria puede crecer
    const L = new Float32Array(mem, ex.pm_motor_salida(this.h, 0), n);
    const R = new Float32Array(mem, ex.pm_motor_salida(this.h, 1), n);
    const dSube = 1 / (T_SUBE * sampleRate), dBaja = 1 / (T_BAJA * sampleRate);
    for (let j = 0; j < n; j++) {
      if (this.nivel < this.objetivo) this.nivel = Math.min(this.objetivo, this.nivel + dSube);
      else if (this.nivel > this.objetivo) this.nivel = Math.max(this.objetivo, this.nivel - dBaja);
      const g = 0.5 * (1 - Math.cos(Math.PI * this.nivel));
      out[0][j] = L[j] * g;
      if (out[1]) out[1][j] = R[j] * g;
      this.anillo[(this.pos + j) % VENTANA] = L[j] * g;
    }
    this.pos = (this.pos + n) % VENTANA;
    const fin = ex.pm_motor_termino(this.h) === 1;
    this.desde += n;
    if (this.desde >= CADA || fin) {
      this.desde = 0;
      const sonando = ex.pm_motor_reproduciendo(this.h) === 1;
      this.port.postMessage({ tipo: "estado", pulso: ex.pm_motor_pulso(this.h), tiempo: currentTime + n / sampleRate, reproduciendo: sonando, orden: this.orden });
      const k = ex.pm_motor_medidores(this.h, this.flotantesMedidores(), 66);
      const v = new Float32Array(ex.memory.buffer, this.pMedidores, k);
      this.port.postMessage({ tipo: "medidores", maestro: v[0], lufs: v[1], pistas: v.slice(2) });
      const c = new Float32Array(VENTANA);
      c.set(this.anillo.subarray(this.pos));
      c.set(this.anillo.subarray(0, this.pos), VENTANA - this.pos);
      this.port.postMessage({ tipo: "datos", canales: [c] }, [c.buffer]);
    }
    return true;
  }

  /** Búfer fijo (en la memoria del núcleo) para leer los medidores sin reservar en cada bloque. */
  flotantesMedidores() {
    if (!this.pMedidores) this.pMedidores = this.ex.pm_reservar(66 * 4);
    return this.pMedidores;
  }
}

registerProcessor("pm-motor", ProcesadorPM);
