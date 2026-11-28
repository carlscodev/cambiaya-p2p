#!/usr/bin/env sh
# Publica el proxy en el espejo público que Render puede leer.
#
# Render no accede al monorepo privado sin su GitHub App, así que el servicio
# se despliega desde https://github.com/carlscodev/cambiaya-p2p. Este guion
# reemplaza el contenido del espejo con `server/p2p-proxy` (sin secretos) y
# conserva su historial.
#
# Uso: server/p2p-proxy/deploy/sync-mirror.sh
set -eu

SOURCE=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
WORK=${TMPDIR:-/tmp}/cambiaya-p2p-mirror
REPO=${MIRROR_REPO:-https://github.com/carlscodev/cambiaya-p2p.git}

rm -rf "$WORK"
git clone --quiet --depth 1 "$REPO" "$WORK"
find "$WORK" -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} +
cp -R "$SOURCE"/. "$WORK"/
mkdir -p "$WORK/.github/workflows"
cp "$WORK/deploy/keepalive.yml" "$WORK/.github/workflows/keepalive.yml"

cd "$WORK"
git add -A
if git diff --cached --quiet; then
  echo "sin cambios que publicar"
  exit 0
fi
git -c user.name=CambiaYa -c user.email=dev@cambiaya.app \
  commit --quiet -m "sincroniza proxy P2P desde el monorepo"
git push --quiet origin HEAD:master
echo "publicado en $REPO; Render reconstruye si autoDeploy está activo"
