#!/usr/bin/env sh
# Lanzador para macOS y Linux: comprueba requisitos, instala dependencias y abre el navegador.
cd "$(dirname "$0")" || exit 1

if ! command -v node >/dev/null 2>&1; then
  echo "No se encontró Node.js (versión 22 o superior)."
  echo "  macOS:  brew install node"
  echo "  Linux:  https://nodejs.org  (o nvm / fnm)"
  exit 1
fi

NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "Tu Node.js es la versión $(node -v). Necesitas la 22 o superior: https://nodejs.org"
  exit 1
fi

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "⚠️  No se encontró FFmpeg. Sin él no se pueden crear stickers."
  echo "  macOS:          brew install ffmpeg"
  echo "  Debian/Ubuntu:  sudo apt install ffmpeg"
  echo ""
fi

if [ ! -d node_modules ]; then
  echo "Instalando dependencias por primera vez..."
  npm install --no-fund --no-audit || exit 1
fi

OPEN_BROWSER=1 exec node src/server.js
