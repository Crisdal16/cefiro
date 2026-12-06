// Cerebro y memoria de la conexión con la máquina.
// Decide cuándo un fallo es de verdad un corte (y no un tropiezo suelto del webserver),
// cuándo hay que volver a buscar la máquina en la red (por si el router le cambió la IP)
// y recuerda las incidencias para poder explicar por qué se pierde la conexión.

export const TOLERANCIA = 3;                 // sondeos fallidos seguidos antes de dar el corte por bueno
export const BUSCAR_TRAS_MS = 10_000;        // tiempo sin respuesta antes de buscar la máquina en la red
export const BUSCAR_CADA_MS = 60_000;        // separación mínima entre búsquedas
const MAX_INCIDENCIAS = 50;

export function causaDe(mensaje = '') {
  if (/no responde/i.test(mensaje)) return 'sin-respuesta';
  if (/no se entiende|rechaz/i.test(mensaje)) return 'error-maquina';
  if (/configurada/i.test(mensaje)) return 'sin-configurar';
  return 'otra';
}

export function memoriaVacia() {
  return {
    mac: null, ultimoHost: null, ultimoOk: null,
    cortes: 0, minutosSinConexion: 0, cambiosDeIp: 0, tropiezos: 0,
    causas: {}, incidencias: [],
  };
}

export class Salud {
  constructor({ memoria, now = () => Date.now() } = {}) {
    this.now = now;
    this.m = { ...memoriaVacia(), ...(memoria ?? {}) };
    this.fallosSeguidos = 0;
    this.desde = null;
    this.ultimaBusqueda = 0;
    this.cambiada = false;
  }

  // Sondeo correcto. Devuelve la duración del corte si lo había.
  exito({ host, mac } = {}) {
    const t = this.now();
    let corte = null;
    if (this.fallosSeguidos > 0 && this.fallosSeguidos < TOLERANCIA) this.m.tropiezos++;
    if (this.desde && this.fallosSeguidos >= TOLERANCIA) {
      corte = t - this.desde;
      this.m.minutosSinConexion += Math.round(corte / 60_000);
      const ultima = this.m.incidencias.at(-1);
      if (ultima && !ultima.fin) ultima.fin = t;
    }
    const huboFallo = this.fallosSeguidos > 0;
    this.fallosSeguidos = 0;
    this.desde = null;
    // Solo se guarda en disco si algo cambia, o cada 5 minutos (no en cada sondeo).
    if (huboFallo || (host && host !== this.m.ultimoHost) || (mac && mac !== this.m.mac) || t - (this.m.ultimoOk ?? 0) > 5 * 60_000) this.cambiada = true;
    if (host) this.m.ultimoHost = host;
    if (mac) this.m.mac = mac;
    this.m.ultimoOk = t;
    return corte;
  }

  // Sondeo fallido. Dice si hay que mostrar el error y si toca buscar la máquina.
  fallo(mensaje, host) {
    const t = this.now();
    this.fallosSeguidos++;
    this.desde ??= t;
    const causa = causaDe(mensaje);
    const mostrar = this.fallosSeguidos >= TOLERANCIA;
    if (this.fallosSeguidos === TOLERANCIA) {
      this.m.cortes++;
      this.m.causas[causa] = (this.m.causas[causa] ?? 0) + 1;
      this.m.incidencias.push({ inicio: this.desde, fin: null, causa, host: host ?? null, detalle: mensaje });
      if (this.m.incidencias.length > MAX_INCIDENCIAS) this.m.incidencias.shift();
      this.cambiada = true;
    }
    const buscar = t - this.desde >= BUSCAR_TRAS_MS && t - this.ultimaBusqueda >= BUSCAR_CADA_MS;
    if (buscar) this.ultimaBusqueda = t;
    return { mostrar, buscar, causa };
  }

  // Entre lo encontrado en la red, cuál es nuestra máquina.
  elegir(encontradas) {
    if (!encontradas?.length) return null;
    // Conocida la MAC, nunca se cambia a otra máquina (la de un vecino, un segundo sistema…).
    if (this.m.mac) return encontradas.find((e) => e.mac && e.mac.toLowerCase() === this.m.mac.toLowerCase()) ?? null;
    return encontradas.length === 1 ? encontradas[0] : null;
  }

  ipCambiada(anterior, nueva) {
    this.m.cambiosDeIp++;
    const ultima = this.m.incidencias.at(-1);
    if (ultima && !ultima.fin) ultima.detalle = `La máquina cambió de IP: ${anterior} → ${nueva}`;
    this.cambiada = true;
  }

  // Explicación en llano de por qué se ha ido perdiendo la conexión.
  diagnostico({ rssi } = {}) {
    const d = [];
    const c = this.m.causas;
    if (this.m.cambiosDeIp > 0) {
      d.push(`El router ha cambiado la IP de la máquina ${this.m.cambiosDeIp} ${this.m.cambiosDeIp === 1 ? 'vez' : 'veces'}. Céfiro la reconoce por su MAC y se reconecta solo en unos segundos; si quieres evitarlo del todo, resérvale una IP fija en el router.`);
    }
    if ((c['sin-respuesta'] ?? 0) > 0) {
      let t = `La máquina ha dejado de responder ${c['sin-respuesta']} ${c['sin-respuesta'] === 1 ? 'vez' : 'veces'}.`;
      if (rssi != null && rssi < -70) t += ` Su WiFi llega débil (${rssi} dBm): acercar el router o poner un repetidor lo arreglaría.`;
      d.push(t);
    }
    if ((c['error-maquina'] ?? 0) > 0) {
      d.push(`La máquina ha devuelto errores ${c['error-maquina']} ${c['error-maquina'] === 1 ? 'vez' : 'veces'}; suele pasar si otra app (la oficial de Airzone, por ejemplo) le habla a la vez.`);
    }
    if (this.m.tropiezos > 0) {
      d.push(`Fallos sueltos que Céfiro ha tapado sin que se notara: ${this.m.tropiezos}.`);
    }
    if (!d.length) d.push('Sin cortes registrados.');
    return d;
  }

  resumen(extra = {}) {
    return {
      conectada: this.fallosSeguidos < TOLERANCIA,
      fallosSeguidos: this.fallosSeguidos,
      desde: this.desde,
      memoria: this.m,
      diagnostico: this.diagnostico(extra),
    };
  }
}
