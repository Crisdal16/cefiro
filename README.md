# Céfiro

<img src="public/icon.svg" width="96" alt="Logo de Céfiro">

Aplicación web propia que permite manejar desde el móvil un sistema de climatización por zonas Airzone, comunicándose únicamente con la **API local** de la máquina. No requiere cuenta en la nube ni pagar suscripción.

> Proyecto independiente, sin afiliación con Airzone. «Airzone» es una marca de su propietario y se menciona solo para señalar la compatibilidad. Su uso corre por tu cuenta y riesgo.

## Funciones

- **Zonas**: muestra la temperatura, la humedad y el estado de cada zona; permite encenderlas y apagarlas, fijar la consigna en pasos de 0,5°, cambiar el modo del sistema y programar el apagado automático (sleep).
- **Control global**: enciende o apaga todo de una vez, o fija una misma temperatura en todas las habitaciones o únicamente en las que selecciones. También cambia el modo de toda la casa (calor, frío, ventilación, seco o parado).
- **Escenas**: con un toque dejan varias zonas en el estado que definas (por ejemplo, dormitorios a 21° con apagado automático y el resto apagado). Viene con un «Modo noche» que puedes editar.
- **Escenas y rutinas detalladas**: en cada una eliges el modo de la casa (calor, frío, ventilación, seco o parado) y, habitación por habitación, si se enciende, se apaga o no se toca y a qué temperatura. Incluyen botones para encender o apagar todas, poner la misma temperatura en todas y un resumen en llano de lo que va a pasar. La consigna se ajusta a los límites del modo que se elige.
- **Rutinas a una hora**: en unos días de la semana o en una fecha concreta. Pueden tener hora de fin (por ejemplo, de 7:00 a 9:00), y al terminar apagan lo que encendieron o aplican otra escena; si la franja cruza la medianoche, el fin cae al día siguiente. Cada rutina hace lo que elijas en ella o usa una escena guardada. Se pueden probar al momento y la lista muestra cuándo será la próxima vez.
- **Rutinas por temperatura**: actúan cuando una habitación baja o sube de un valor, con la opción de limitarlas a una franja horaria. Tienen medio grado de margen para no dispararse una y otra vez con lecturas que bailan.
- **Pausa de vacaciones**: detiene todas las rutinas hasta el día que elijas.
- Es el servidor quien ejecuta las rutinas, incluso con el móvil apagado. Si el equipo estuvo suspendido unos minutos, al despertar ejecuta lo que se haya perdido (hasta 30 minutos).
- **Conexión que se cura sola**: tolera los fallos sueltos del webserver y, si el router le cambia la IP a la máquina (pasa a menudo al reiniciarlo), la vuelve a encontrar por su MAC en unos segundos. Recuerda los cortes y explica en llano por qué se producen.
- **Histórico**: registra una muestra cada 5 minutos y traza la gráfica de las últimas 24 horas de cada zona (los datos se guardan 90 días).
- **Uso de la semana**: indica cuánto tiempo ha funcionado la máquina cada día y, si introduces su potencia y el precio de la luz, estima los kWh y los euros.
- **Tiempo exterior** (opcional): temperatura de la localidad que elijas, obtenida de [Open-Meteo](https://open-meteo.com).
- **Detección automática** de la máquina dentro de la red.
- **Instalable** en la pantalla de inicio del móvil.
- **Acceso con contraseña**; mientras no se defina una, se bloquea toda conexión procedente de fuera de casa.

## Requisitos

- Un Airzone con webserver cuya API local esté disponible en el puerto 3000.
- Un equipo encendido de forma permanente y conectado a la misma red. Para probar sirve cualquier Mac o PC; para dejarlo fijo, mira [Dónde instalarlo](#dónde-instalarlo).
- [Node.js](https://nodejs.org) 22.5 o superior. No se necesita ninguna otra dependencia.

## Arrancar

```bash
npm start
```

Entra en `http://localhost:8787`. Desde el móvil, con la misma WiFi, abre `http://IP-DEL-EQUIPO:8787` y elige «Añadir a pantalla de inicio».

### En Windows, como aplicación junto al reloj

```powershell
powershell -ExecutionPolicy Bypass -File windows\instalar.ps1
```

Deja un icono en la bandeja del sistema (junto al reloj), con accesos en el Escritorio y en el menú Inicio, y lo arranca con Windows. Al pulsar el icono se abre Céfiro en su propia ventana. El menú permite reiniciarlo, copiar la dirección para el móvil, ver el estado de la conexión y el registro. El icono avisa si se pierde la conexión con la máquina y reinicia Céfiro si deja de responder.

Si la red tiene un solo Airzone, Céfiro lo localiza por sí mismo. En caso contrario, configúralo en Ajustes o al lanzar el programa:

| Variable | Para qué | Por defecto |
|---|---|---|
| `AIRZONE_HOST` | IP de la máquina | búsqueda automática |
| `PORT` | Puerto de Céfiro | `8787` |
| `CEFIRO_DATA` | Carpeta de datos | `~/.cefiro` |

## Dónde instalarlo

Céfiro tiene que correr **dentro de tu casa**, en la misma red que el Airzone: la API local no se ve desde internet.

**Lo ideal: una Raspberry Pi.** Pequeña, silenciosa y gasta muy poco (unos 5 W), así que puede estar encendida todo el año sin notarse en la factura. Céfiro apenas consume, de modo que basta un modelo modesto; si además quieres usarla para otras cosas de casa (NAS, copias de seguridad, Home Assistant…), mejor una Raspberry Pi 5 con SSD. Conéctala al router por cable.

Otras opciones que también funcionan:

| Equipo | Cuándo tiene sentido |
|---|---|
| Mini PC (Intel N100/N150 o similar) | Si vas a montar muchos servicios a la vez; a veces sale por un precio parecido al de una Raspberry ya equipada |
| Un NAS con Docker o Node | Si ya tienes uno encendido siempre |
| Un ordenador viejo | Si ya lo tienes; gasta más luz |
| Tu Mac o PC de diario | Solo para probar: si se duerme o se apaga, se paran las rutinas y el histórico |

## Control desde fuera de casa

Con Céfiro en casa, en tu WiFi entras directamente con `http://IP-DEL-EQUIPO:8787`. Para usarlo desde fuera hay varias formas. **Antes de usar cualquiera, pon una contraseña en Ajustes**: sin ella, Céfiro rechaza las conexiones que llegan por túnel o proxy.

| Opción | Cómo funciona | A favor | En contra |
|---|---|---|---|
| **[Tailscale](https://tailscale.com)** (recomendada) | Red privada entre tu móvil y el equipo de casa | Gratis para uso personal, no abre puertos, se instala en minutos, cifrado | Hay que tener la app de Tailscale activa en el móvil |
| **[Cloudflare Tunnel](https://www.cloudflare.com/products/tunnel/)** | El equipo de casa abre un túnel hacia Cloudflare y recibes una dirección `https://` propia | Entras desde cualquier navegador, con HTTPS (necesario para instalarla como app desde fuera) y sin abrir puertos | Necesitas un dominio propio y una cuenta de Cloudflare; puedes añadir su control de acceso por correo |
| **WireGuard** en tu router o en un servidor propio | VPN clásica hacia casa | Todo bajo tu control | Configuración más técnica; muchos routers de operadora no lo traen |
| **VPS + túnel** | Céfiro detrás de un servidor en internet que se une a casa por WireGuard o Tailscale | Una dirección fija y profesional | Pagas el servidor y lo mantienes tú |
| Abrir un puerto del router | Reenviar un puerto hacia Céfiro | No requiere nada más | **No recomendado**: queda expuesto a internet; si lo haces, limita el origen a una IP y usa HTTPS |

**Nunca abras el puerto 3000 de la máquina Airzone a internet**: su API no tiene contraseña.

## Seguridad

- La API local de Airzone carece de contraseña, de modo que cualquiera conectado a tu red puede enviarle órdenes. No expongas el puerto 3000 de la máquina a internet.
- Antes de publicar Céfiro fuera de casa, define una contraseña en Ajustes. Si no hay ninguna, el servidor descarta todo lo que llegue mediante un proxy o un túnel.
- Como máquina, Céfiro solo admite una IP de red local.
- Lo único que sale de tu red es la consulta del tiempo exterior, y únicamente si la activas: a Open-Meteo se le envían las coordenadas aproximadas (dos decimales) de la localidad elegida.

- Sin contraseña, Céfiro solo responde a nombres de casa (la IP del equipo, `localhost`, el nombre del equipo, `.local` o Tailscale). Así una web ajena no puede manejarlo mediante *DNS rebinding*.
- Las órdenes solo se aceptan en JSON y desde el propio Céfiro, lo que frena los envíos falsos desde otras webs (CSRF).
- Los intentos fallidos de contraseña se cuentan por dirección, con esperas cada vez más largas: un intruso no puede dejar fuera a los de casa.

## Cómo está hecho

| Archivo | Qué contiene |
|---|---|
| `server/domain.mjs` | Reglas puras: límites de consigna, órdenes, escenas, horarios |
| `server/airzone.mjs` | Cliente de la API local, cola de órdenes espaciadas, búsqueda en la red |
| `server/store.mjs` | Datos en SQLite (el módulo integrado de Node) |
| `server/auth.mjs` | Contraseña (scrypt), sesiones y protecciones de red |
| `server/salud.mjs` | Cerebro y memoria de la conexión: cortes, búsqueda por MAC, diagnóstico |
| `windows/` | Instalador y aplicación de la bandeja de Windows |
| `server/index.mjs` | Servidor HTTP, API propia, horarios y muestreo |
| `public/` | La web app: HTML, CSS y JavaScript sin compilar |

```bash
npm test
```

Node aún marca el módulo `node:sqlite` como experimental; `npm start` suprime ese aviso.

## Pendiente

- Una guía paso a paso para instalarlo en una Raspberry Pi como servicio que arranca solo.
- Una guía paso a paso para Tailscale y Cloudflare Tunnel.
- El antihielo y la dirección del aire se ven, pero no se pueden modificar: en la instalación de prueba (webserver `ws_az` 4.21), la API local da por buena la orden sin llegar a aplicarla.
- El consumo es una estimación basada en el tiempo de funcionamiento; la API local de esa instalación no ofrece medidas eléctricas.

## Licencia

MIT.
