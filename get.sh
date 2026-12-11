#!/usr/bin/env bash
# Installation en une ligne :
#   curl -fsSL https://raw.githubusercontent.com/Fumki/messages-mcp/main/get.sh | bash
# Télécharge le code dans ~/messages-mcp (ou INSTALL_DIR) puis lance l'installation guidée.
# Relancer la même ligne met le code à jour sans toucher à .env, data/ ni config/config.yaml.
set -euo pipefail
REPO="${REPO:-Fumki/messages-mcp}"
DIR="${INSTALL_DIR:-$HOME/messages-mcp}"
command -v curl >/dev/null || { echo "curl manque : installe-le (apt install curl)"; exit 1; }
command -v tar >/dev/null || { echo "tar manque : installe-le (apt install tar)"; exit 1; }
mkdir -p "$DIR"
curl -fsSL "https://github.com/$REPO/archive/refs/heads/main.tar.gz" | tar -xz -C "$DIR" --strip-components=1
chmod +x "$DIR/messages.sh" "$DIR/install.sh"
echo "Code installé dans $DIR"
cd "$DIR"
exec bash messages.sh install </dev/tty
