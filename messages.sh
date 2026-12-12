#!/usr/bin/env bash
# Connecteur messages : installation et commandes du quotidien.
#   ./messages.sh install       installation guidée (ce que lance install.sh)
#   ./messages.sh url           l'adresse à coller dans Claude
#   ./messages.sh exclure       choisir des conversations à exclure dans une liste numérotée
#   ./messages.sh exclus        voir ce qui est exclu
#   ./messages.sh conversations [texte]   lister les conversations
#   ./messages.sh statut        l'état des services
#   ./messages.sh logs          suivre les logs
#   ./messages.sh whatsapp      relier WhatsApp de nouveau (nouveau QR code)
#   ./messages.sh discord       brancher ou changer le bot Discord
#   ./messages.sh maj           télécharger la dernière version et redémarrer
#   ./messages.sh arreter       tout arrêter
set -euo pipefail
cd "$(dirname "$0")"

B=$'\e[1m'; G=$'\e[32m'; Y=$'\e[33m'; R=$'\e[31m'; N=$'\e[0m'
say()  { printf '%s\n' "$*"; }
step() { printf '\n%s== %s ==%s\n' "$B" "$*" "$N"; }
ok()   { printf '%s✓%s %s\n' "$G" "$N" "$*"; }
warn() { printf '%s!%s %s\n' "$Y" "$N" "$*"; }
die()  { printf '%s✗ %s%s\n' "$R" "$*" "$N" >&2; exit 1; }
ask()  { local a; read -r -p "$1 " a </dev/tty || true; printf '%s' "$a"; }
yes_default() { local a; a=$(ask "$1 [O/n]"); [[ ! "$a" =~ ^[nN] ]]; }
no_default()  { local a; a=$(ask "$1 [o/N]"); [[ "$a" =~ ^[oOyY] ]]; }

SUDO=""
[ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null && SUDO="sudo"

DOCKER="docker"
pick_docker() { if docker info >/dev/null 2>&1; then DOCKER="docker"; else DOCKER="$SUDO docker"; fi; }
command -v docker >/dev/null && pick_docker
docker_cmd() { $DOCKER "$@"; }
dc() { $DOCKER compose "$@"; }

env_get() { grep -E "^$1=" .env 2>/dev/null | tail -1 | cut -d= -f2- || true; }
env_set() {
  touch .env
  if grep -qE "^$1=" .env; then
    local tmp; tmp=$(mktemp)
    awk -v k="$1" -v v="$2" 'BEGIN{FS=OFS="="} $1==k{print k"="v; next} {print}' .env >"$tmp" && cat "$tmp" >.env && rm -f "$tmp"
  else
    printf '%s=%s\n' "$1" "$2" >>.env
  fi
}

new_token() {
  if command -v openssl >/dev/null; then openssl rand -base64 48 | tr '+/' '-_' | tr -d '=\n' | cut -c1-48
  else head -c 64 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n' | cut -c1-48; fi
}

# ---------------------------------------------------------------- tunnel URL ---
public_base() {
  case "$(env_get TUNNEL_MODE)" in
    quick)
      dc logs quicktunnel 2>/dev/null | grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' | tail -1 ;;
    tailscale)
      $SUDO tailscale funnel status 2>/dev/null | grep -oE 'https://[^ /]+' | head -1 ;;
    cloudflare)
      local h; h=$(env_get PUBLIC_HOST); [ -n "$h" ] && printf 'https://%s' "$h" ;;
  esac
}

show_url() {
  local base; base=$(public_base || true)
  if [ -z "$base" ]; then
    warn "Adresse publique pas encore disponible. Réessaie dans 30 secondes : ./messages.sh url"
    return 1
  fi
  say ""
  say "${B}Adresse du connecteur à coller dans Claude :${N}"
  say ""
  say "  ${G}${base}/mcp/$(env_get MCP_TOKEN)${N}"
  say ""
  say "Dans Claude : Réglages > Connecteurs > Ajouter un connecteur personnalisé, colle l'adresse."
  say "Cette adresse donne accès à tes messages : ne la partage avec personne."
  [ "$(env_get TUNNEL_MODE)" = quick ] && warn "Tunnel rapide : l'adresse change si le serveur ou le conteneur redémarre. Relance alors ./messages.sh url et remets-la dans Claude."
  return 0
}

# ------------------------------------------------------------------- docker ---
docker_running() {
  docker_cmd info >/dev/null 2>&1 && return
  if [ "$(uname -s)" = Darwin ]; then
    die "Docker Desktop n'est pas lancé. Ouvre l'app Docker, attends qu'elle affiche « Engine running », puis relance la même commande."
  fi
  $SUDO systemctl start docker 2>/dev/null || true
  sleep 2; pick_docker
  docker_cmd info >/dev/null 2>&1 || die "Docker est installé mais ne tourne pas. Lance « sudo systemctl start docker », puis relance la même commande."
}

ensure_docker() {
  if command -v docker >/dev/null && docker_cmd compose version >/dev/null 2>&1; then
    docker_running
    ok "Docker est là et tourne"
    return
  fi
  if [ "$(uname -s)" = Darwin ]; then
    die "Docker n'est pas installé sur ce Mac. Installe Docker Desktop (https://www.docker.com/products/docker-desktop/), ouvre-le, puis relance la même commande."
  fi
  warn "Docker (avec docker compose) n'est pas installé sur ce serveur."
  yes_default "L'installer maintenant avec le script officiel de Docker ?" || die "Installe Docker, puis relance ./install.sh"
  command -v curl >/dev/null || die "curl manque : installe-le (apt install curl) puis relance."
  curl -fsSL https://get.docker.com | $SUDO sh
  $SUDO systemctl enable --now docker 2>/dev/null || true
  pick_docker
  docker_cmd compose version >/dev/null 2>&1 || die "Docker compose ne répond pas après l'installation."
  docker_running
  ok "Docker installé"
}

owner_uid() { stat -c %u "$1" 2>/dev/null || stat -f %u "$1"; }

prepare_dirs() {
  mkdir -p data config
  [ -f config/config.yaml ] || cp config/config.example.yaml config/config.yaml
  # The container runs as user 1000. Docker Desktop on a Mac maps file owners by itself.
  [ "$(uname -s)" = Darwin ] && return
  if [ "$(owner_uid data)" != "1000" ] || [ "$(owner_uid config)" != "1000" ] || [ "$(owner_uid config/config.yaml)" != "1000" ]; then
    $SUDO chown -R 1000:1000 data config
  fi
}

add_rule() { # source rule
  dc run --rm --no-deps -T messages-mcp node src/cli.js add "$1" "$2" >/dev/null
}

# ------------------------------------------------------------------ discord ---
setup_discord() {
  say ""
  say "Pour Discord il faut un bot (2 minutes) :"
  say "  1. Ouvre https://discord.com/developers/applications > New Application, donne un nom."
  say "  2. Onglet Bot : clique Reset Token et copie le jeton."
  say "     Sur la même page, active « Message Content Intent » et décoche « Public Bot »."
  local tok
  read -r -s -p "  3. Colle le jeton du bot ici (il ne s'affiche pas) : " tok </dev/tty || true; echo
  [ -z "$tok" ] && { warn "Pas de jeton, Discord reste éteint. Plus tard : ./messages.sh discord"; return; }
  env_set DISCORD_TOKEN "$tok"
  local part app_id
  part=$(printf '%s' "$tok" | cut -d. -f1 | tr '_-' '/+')
  while [ $(( ${#part} % 4 )) -ne 0 ]; do part="$part="; done
  app_id=$(printf '%s' "$part" | base64 -d 2>/dev/null || printf '%s' "$part" | base64 -D 2>/dev/null || true)
  if [[ "$app_id" =~ ^[0-9]{15,22}$ ]]; then
    say ""
    say "  4. Invite le bot sur chaque serveur avec ce lien (lecture seule) :"
    say "     ${G}https://discord.com/oauth2/authorize?client_id=${app_id}&scope=bot&permissions=66560${N}"
    say "     Tu peux l'ajouter là où tu as le droit « Gérer le serveur ». Les membres verront le bot."
  else
    say "  4. Invite le bot : onglet OAuth2 > URL Generator, coche « bot », puis « View Channels » et « Read Message History »."
  fi
  ok "Discord configuré"
}

# ----------------------------------------------------------------- whatsapp ---
show_whatsapp_qr() { # [since] : read logs from this time (taken before the container starts)
  local since="${1:-$(date -u -d '-10 seconds' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -v-10S +%Y-%m-%dT%H:%M:%SZ)}"
  say ""
  say "Sur ton téléphone : WhatsApp > Réglages > Appareils connectés > Connecter un appareil."
  say "Scanne le QR code qui va s'afficher. Il change toutes les 20 secondes, scanne le dernier."
  say "(Ctrl+C pour arrêter d'attendre, le serveur continue de tourner.)"
  say ""
  local to=""; command -v timeout >/dev/null && to="timeout --foreground 600"
  trap ':' INT   # Ctrl+C stops the wait only, not the whole script
  # Show the QR blocks (non JSON lines) and WhatsApp warnings, stop once WhatsApp says it is connected.
  ( $to $DOCKER compose logs -f --no-log-prefix --since "$since" messages-mcp 2>&1 || true ) | {
    local seen_qr=0 waited=0 last="" line msg err rc
    while :; do
      IFS= read -r -t 30 line; rc=$?
      if [ "$rc" -ne 0 ]; then
        [ "$rc" -gt 128 ] || break   # end of the logs
        waited=$((waited + 30))
        [ "$seen_qr" = 0 ] && warn "Toujours pas de QR après ${waited} s. Le serveur tourne-t-il ? Regarde : ./messages.sh logs"
        continue
      fi
      case "$line" in
        *'"WhatsApp connecté"'*) ok "WhatsApp relié"; break ;;
        *'déconnecté cet appareil'*) warn "WhatsApp a refusé la liaison. Relance : ./messages.sh whatsapp"; break ;;
        *'"msg":"Scanne ce QR'*) seen_qr=1 ;;
        '{'*)
          if [[ "$line" =~ \"level\":(40|50|60) ]]; then
            msg=$(printf '%s' "$line" | sed -n 's/.*"msg":"\([^"]*\)".*/\1/p')
            err=$(printf '%s' "$line" | sed -n 's/.*"err":"\([^"]*\)".*/\1/p')
            [ -n "$err" ] && msg="$msg ($err)"
            [ -n "$msg" ] && [ "$msg" != "$last" ] && warn "$msg"
            last="$msg"
          elif [[ "$line" == *'"src":"whatsapp"'* ]]; then
            msg=$(printf '%s' "$line" | sed -n 's/.*"msg":"\([^"]*\)".*/\1/p')
            [ -n "$msg" ] && say "  $msg"
          fi ;;
        *) printf '%s\n' "$line" ;;
      esac
    done
  } || true
  trap - INT
  say ""
}

relink_whatsapp() {
  yes_default "Ça va délier l'appareil actuel et afficher un nouveau QR code. Continuer ?" || exit 0
  dc stop messages-mcp
  $SUDO rm -rf data/whatsapp-auth
  local since; since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  dc up -d messages-mcp
  show_whatsapp_qr "$since"
}

# ------------------------------------------------------------------ tunnels ---
setup_tailscale() {
  if ! command -v tailscale >/dev/null; then
    yes_default "Tailscale n'est pas installé. L'installer avec le script officiel ?" || return 1
    curl -fsSL https://tailscale.com/install.sh | $SUDO sh
  fi
  if ! $SUDO tailscale status >/dev/null 2>&1; then
    say "Connexion à Tailscale : ouvre le lien qui s'affiche et connecte-toi (compte gratuit)."
    $SUDO tailscale up
  fi
  say "Ouverture de l'accès public (Funnel). Si un lien s'affiche, ouvre-le pour autoriser Funnel, puis reviens ici."
  $SUDO tailscale funnel --bg 8787
  env_set TUNNEL_MODE tailscale
  env_set COMPOSE_PROFILES ""
  ok "Tailscale Funnel actif"
}

setup_cloudflare() {
  say ""
  say "Dans Cloudflare : Zero Trust > Networks > Tunnels > Create a tunnel (Cloudflared)."
  say "Dans « Public Hostname », mets ton sous-domaine (ex. mcp.ton-domaine.com),"
  say "Service : HTTP, URL : messages-mcp:8787"
  local host tok
  host=$(ask "Le nom complet choisi (ex. mcp.ton-domaine.com) :")
  read -r -s -p "Le jeton du tunnel (la longue chaîne après --token, ne s'affiche pas) : " tok </dev/tty || true; echo
  [ -z "$host" ] || [ -z "$tok" ] && return 1
  env_set PUBLIC_HOST "$host"
  env_set CLOUDFLARE_TUNNEL_TOKEN "$tok"
  env_set TUNNEL_MODE cloudflare
  env_set COMPOSE_PROFILES cloudflare
  ok "Tunnel Cloudflare configuré"
}

setup_quick() {
  env_set TUNNEL_MODE quick
  env_set COMPOSE_PROFILES quick
  ok "Tunnel rapide choisi"
}

choose_tunnel() {
  say "Claude doit pouvoir joindre ce serveur. Trois façons, aucune n'ouvre de port :"
  say "  1) Tailscale Funnel : adresse fixe, compte Tailscale gratuit (recommandé)"
  say "  2) Tunnel rapide Cloudflare : rien à créer, mais l'adresse change à chaque redémarrage"
  say "     et il faut alors la recoller dans Claude"
  say "  3) Ton propre domaine sur Cloudflare : adresse fixe, un peu plus de réglages"
  local c; c=$(ask "Ton choix [1] :")
  case "${c:-1}" in
    2) setup_quick ;;
    3) setup_cloudflare || { warn "Réglages incomplets, je passe au tunnel rapide."; setup_quick; } ;;
    *) setup_tailscale || { warn "Tailscale non installé, je passe au tunnel rapide."; setup_quick; } ;;
  esac
}

wait_for_url() {
  local i
  for i in $(seq 1 20); do
    [ -n "$(public_base || true)" ] && return 0
    sleep 3
  done
  return 1
}

# ------------------------------------------------------------------ install ---
install() {
  say "${B}Connecteur messages : Discord + WhatsApp, stockés sur ce serveur, en lecture seule pour Claude.${N}"

  step "1/5 Docker"
  ensure_docker

  step "2/5 Réglages"
  [ -f .env ] || cp .env.example .env
  if [ -z "$(env_get MCP_TOKEN)" ]; then env_set MCP_TOKEN "$(new_token)"; ok "Jeton secret généré"; else ok "Jeton secret déjà présent"; fi
  prepare_dirs

  if yes_default "Brancher WhatsApp ?"; then env_set WHATSAPP_ENABLED true; WA=1; else env_set WHATSAPP_ENABLED false; WA=0; fi
  if [ -n "$(env_get DISCORD_TOKEN)" ]; then
    ok "Bot Discord déjà configuré"
  elif no_default "Brancher Discord aussi (il faut créer un bot, 2 minutes) ?"; then
    setup_discord
  fi

  step "3/5 Conversations à ne jamais lire"
  say "Donne les numéros WhatsApp ou les noms de conversation à exclure, un par ligne."
  say "Exemples : +33 6 12 34 56 78   ou   Maman   ou   contains:famille"
  say "Entrée vide pour terminer. Tu pourras aussi choisir dans une liste plus tard (./messages.sh exclure)."
  dc build messages-mcp >/dev/null
  while :; do
    local r; r=$(ask ">")
    [ -z "$r" ] && break
    local phone_re='^[+0-9][0-9 ().-]{5,}$'
    if [[ "$r" =~ $phone_re ]]; then add_rule whatsapp "$r"
    else add_rule whatsapp "$r"; add_rule discord "$r"; fi
    ok "Exclu : $r"
  done

  step "4/5 Accès pour Claude"
  if [ -z "$(env_get TUNNEL_MODE)" ]; then choose_tunnel; else ok "Tunnel déjà choisi : $(env_get TUNNEL_MODE)"; fi

  step "5/5 Démarrage"
  local since; since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  dc up -d --build
  ok "Serveur lancé"
  [ "$WA" = 1 ] && show_whatsapp_qr "$since"

  wait_for_url || true
  show_url || true
  say ""
  say "Ensuite, quand l'historique est arrivé (quelques minutes) : ${B}./messages.sh exclure${N}"
  say "pour retirer d'autres conversations en tapant leurs numéros dans une liste."
}

case "${1:-}" in
  install)        install ;;
  url)            show_url ;;
  exclure)        dc exec -it messages-mcp node src/cli.js pick ;;
  exclus)         dc exec messages-mcp node src/cli.js excluded ;;
  conversations)  shift; dc exec messages-mcp node src/cli.js chats "$@" ;;
  statut)         dc ps; [ "$(env_get TUNNEL_MODE)" = tailscale ] && $SUDO tailscale funnel status || true ;;
  logs)           dc logs -f --tail 100 ;;
  whatsapp)       env_set WHATSAPP_ENABLED true; relink_whatsapp ;;
  discord)        setup_discord; dc up -d messages-mcp ;;
  maj)            say "Téléchargement de la dernière version du code…"
                  curl -fsSL "https://github.com/${REPO:-Fumki/messages-mcp}/archive/refs/heads/main.tar.gz" | tar -xz --strip-components=1 \
                    && exec bash ./messages.sh _rebuild ;;
  _rebuild)       chmod +x messages.sh install.sh get.sh 2>/dev/null || true
                  dc pull --ignore-buildable 2>/dev/null || true; dc up -d --build; ok "Mis à jour" ;;
  arreter)        dc down ;;
  *)              sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//' ;;
esac
