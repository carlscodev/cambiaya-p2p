# Proxy P2P de CambiaYa

Servicio mínimo que consulta los libros públicos de **Binance P2P** y
**Bybit P2P** para USDT/VES y devuelve el contrato JSON que consume la app.
Existe para que el APK nunca hable con los exchanges ni contenga credenciales.

- **Sin claves ni secretos**: los libros P2P son públicos y el proxy no pide
  API keys. En el APK solo viaja la URL pública del proxy.
- **Sin datos de usuarios**: no recibe ni registra cuentas, teléfonos, montos ni
  IPs. El log es una línea por petición con método, ruta, estado y duración.
- **Cache de 30 s** y una sola consulta upstream por exchange y ventana: el
  proxy no amplifica tráfico aunque reciba muchas peticiones.
- **Rate limit** de 60 peticiones por minuto por IP (configurable).

## Endpoints

| Ruta | Devuelve |
|---|---|
| `GET /binance` | Mejor tasa Binance P2P USDT/VES |
| `GET /bybit` | Mejor tasa Bybit P2P USDT/VES |
| `GET /healthz` | Estado del servicio (sin datos de mercado) |
| `GET /` | Documentación breve del contrato |

Respuesta:

```json
{
  "price": 1091.5,
  "bid": 1091,
  "ask": 1091.5,
  "observedAt": "2026-11-27T21:27:26.786Z",
  "source": "binance",
  "via": "direct",
  "method": "median-5",
  "samples": { "ask": 5, "bid": 5 },
  "fetchedAt": "2026-11-27T21:27:26.786Z"
}
```

- `price`: bolívares por 1 USDT para **comprar** USDT (lo que paga la persona).
- `bid` / `ask`: mejor compra y mejor venta cuando están disponibles.
- `observedAt`: hora real de la observación. Si el proxy usó un agregado, es la
  hora de captura del agregado, no la hora de la respuesta.
- `via`: `direct` si consultó el exchange; `usdt.com.ve` si usó el respaldo.
- El APK ignora los campos extra; solo exige `price` positivo y usa
  `observedAt` si viene.

### Cómo se calcula el precio

Se consultan los anuncios de venta y de compra, se descartan los que tienen
menos de 10 USDT disponibles y se toma la **mediana de las 5 mejores ofertas**.
Es el mismo criterio que usan los tableros venezolanos y evita que un anuncio
con 0,35 USDT mueva la cifra. `method` y `samples` quedan en la respuesta para
auditarla.

### Respaldo cuando el exchange bloquea al servidor

Bybit bloquea por país algunos rangos (por ejemplo, Estados Unidos devuelve un
403 de CloudFront). Si el acceso directo falla, el proxy usa el agregado
público de [usdt.com.ve](https://www.usdt.com.ve/) —que publica la mediana del
libro de Bybit/Binance cada pocos minutos bajo CC-BY-4.0— y devuelve la hora de
captura del agregado en `observedAt`. La respuesta incluye
`"via": "usdt.com.ve"` y la atribución.

Se puede desactivar con `AGGREGATOR_FALLBACK=false`; en ese caso, si el
exchange no responde, el endpoint devuelve un error y la app muestra el estado
honesto que ya conoce (caché o SIM), nunca un precio inventado.

## Ejecutar

```bash
node --version   # 20 o superior
npm test
PORT=8080 node src/server.mjs
curl http://127.0.0.1:8080/binance
```

Variables:

| Variable | Por defecto | Uso |
|---|---|---|
| `PORT` | `8080` | Puerto |
| `HOST` | `0.0.0.0` | Interfaz |
| `CACHE_TTL_MS` | `30000` | Vida del caché |
| `RATE_LIMIT_PER_MINUTE` | `60` | Límite por IP (`0` lo apaga) |
| `AGGREGATOR_FALLBACK` | `true` | Respaldo usdt.com.ve |
| `TRUST_PROXY` | `false` | Usar `X-Forwarded-For` detrás de un proxy propio |
| `REQUEST_TIMEOUT_MS` | `6000` | Tiempo máximo por upstream |

## Desplegar

### Cloudflare Workers (sin servidor propio)

El Worker reutiliza los mismos parsers y la misma mediana que el servicio Node.
No hay claves en el código; el token solo se usa para desplegar.

```bash
cd server/p2p-proxy
export CLOUDFLARE_API_TOKEN=...        # permiso "Edit Cloudflare Workers"
export CLOUDFLARE_ACCOUNT_ID=...
npm test
npm run deploy:cf
```

Wrangler publica en `https://cambiaya-p2p.<tu-subdominio>.workers.dev`; esa es
la URL que se inyecta al APK. El Worker cachea 30 s en el borde con la Cache API
y limita por isolate; si necesitas un límite global, añade una regla de rate
limiting en Cloudflare. `wrangler.toml` fija el nombre y la fecha de
compatibilidad.

### Render (servicio gestionado)

Render no puede leer el monorepo privado sin conectar su GitHub App, así que el
servicio se despliega desde un espejo público que solo contiene esta carpeta:
`https://github.com/carlscodev/cambiaya-p2p`. El espejo no tiene claves; se
regenera con:

```bash
server/p2p-proxy/deploy/sync-mirror.sh
```

El servicio de producción es un *web service* Docker en Oregón, plan free, con
`healthCheckPath: /healthz` y las variables `AGGREGATOR_FALLBACK=true`,
`CACHE_TTL_MS=30000`, `RATE_LIMIT_PER_MINUTE=60` y `TRUST_PROXY=true`. Publica
en `https://cambiaya-p2p.onrender.com` y reconstruye al hacer push al espejo.

El plan free duerme el servicio tras 15 minutos sin tráfico, pero el *health
check* de Render consulta `/healthz` cada 5 segundos y en la práctica lo
mantiene despierto: el servicio acumuló 44 h 47 min de `uptime` sin
interrupciones. No se añadió ningún ping externo. Aun así, Render puede
reiniciar el servicio o cambiar esa política, y cada mes hay 750 horas de
instancia free (un mes de 31 días consume 744): si se agotan o el servicio
duerme, la primera consulta tarda unos 12 segundos medidos (Render documenta
hasta un minuto) y la app baja a `GUARDADO` con su
hora, nunca a una cifra inventada. Para disponibilidad garantizada, usa el plan
pago de Render o el Worker de Cloudflare.

### Docker + Caddy (VPS)

`docker-compose.yml` levanta el proxy y Caddy con HTTPS automático. Antes de
arrancar, cambia el dominio en `deploy/Caddyfile` y apunta su DNS a la máquina:

```bash
cd server/p2p-proxy
$EDITOR deploy/Caddyfile
docker compose up -d --build
docker compose logs -f proxy
```

Caddy escucha en 80/443 y hace el relevo a `proxy:8080`; el puerto del proxy no
se publica fuera del host. Si usas otro reverse proxy, publica solo
`127.0.0.1:8080` y deja que él termine el TLS.

### systemd

```bash
sudo useradd --system --home /opt/cambiaya-p2p cambiaya
sudo rsync -a server/p2p-proxy/ /opt/cambiaya-p2p/
sudo cp deploy/cambiaya-p2p.service /etc/systemd/system/
sudo systemctl enable --now cambiaya-p2p
```

### Verificación

```bash
curl -fsS https://p2p.ejemplo.com/healthz
curl -fsS https://p2p.ejemplo.com/binance | jq '.price, .observedAt, .via'
curl -fsS https://p2p.ejemplo.com/bybit   | jq '.price, .observedAt, .via'
```

## Configurar la app

La URL se inyecta al compilar; no hay claves en el APK:

```bash
./gradlew :androidApp:assembleRelease \
  -Pcambiaya.binanceProxyUrl=https://p2p.ejemplo.com/binance \
  -Pcambiaya.bybitProxyUrl=https://p2p.ejemplo.com/bybit
```

Sin URL, Binance y Bybit se muestran como `SIM` y no alimentan historial ni
alertas, como hasta ahora.

## Antes de publicar

La URL que se inyecta al APK debe ser **estable y con HTTPS**. Un túnel de
pruebas o un puerto de sandbox sirve para QA, pero deja de responder cuando se
apaga la máquina y la app vuelve a caché/SIM. Para un release:

1. Despliega el proxy en un host con IP fija o DNS propio (o en Render con el
   keep-alive activo).
2. Comprueba `/healthz`, `/binance` y `/bybit` desde una red externa.
3. Compila el release con esa URL y verifica que la app muestra `EN VIVO` y la
   nota `Proxy P2P` (o `Proxy P2P · vía usdt.com.ve`).
4. Si el proxy falla, la app debe seguir mostrando `GUARDADO` o `SIM`, nunca un
   precio inventado.

## Límites honestos

- El proxy no garantiza que el exchange acepte una operación: solo publica el
  precio del libro en el momento indicado.
- El respaldo agregado puede tener unos minutos de retraso; por eso se devuelve
  su `observedAt` real y la app lo muestra.
- El servicio no sustituye los términos de uso de Binance, Bybit ni usdt.com.ve.
  Antes de un despliegue público conviene revisarlos y, si corresponde, pedir
  permiso o acordar atribución.
