# Connecteur messages (Discord + WhatsApp) pour Claude

Un petit serveur qui tourne chez toi, lit ton WhatsApp (comme un appareil lié) et les serveurs Discord où tu invites un bot, garde tout dans une base sur ton serveur, et laisse Claude **lire**. Rien ne peut être envoyé.

Les conversations que tu exclus ne sont jamais stockées. Si tu en exclus une plus tard, ses messages déjà stockés sont effacés.

## Installer

Il faut un serveur Linux (un VPS, ou une machine chez toi qui reste allumée). Docker s'installe tout seul s'il manque.

Sur ton serveur, colle cette ligne :

```bash
curl -fsSL https://raw.githubusercontent.com/Fumki/messages-mcp/main/get.sh | bash
```

(Sans accès à GitHub depuis le serveur, `installer-messages.sh` fait la même chose en un seul fichier : envoie-le avec `scp`, puis `bash installer-messages.sh`.)

L'installeur fait tout et te pose 4 questions :

1. **WhatsApp ?** Oui, puis à la fin tu scannes un QR code (WhatsApp > Réglages > Appareils connectés > Connecter un appareil).
2. **Discord ?** Si oui, il te dit où créer le bot (2 minutes), tu colles son jeton, et il t'affiche le lien pour l'inviter sur tes serveurs.
3. **Conversations à exclure :** tape des numéros (`+33 6 12 34 56 78`) ou des noms (`Maman`), Entrée vide pour finir.
4. **Comment Claude joint le serveur :**
   - **Tailscale Funnel** (recommandé) : adresse fixe, il faut un compte Tailscale gratuit. L'installeur affiche un lien pour te connecter, puis un lien pour autoriser Funnel.
   - **Tunnel rapide** : rien à créer, mais l'adresse change à chaque redémarrage du serveur, et il faut alors la recoller dans Claude.
   - **Ton domaine sur Cloudflare** : adresse fixe, un peu plus de réglages dans Cloudflare.

À la fin, il affiche **l'adresse du connecteur**. Dans Claude : Réglages > Connecteurs > Ajouter un connecteur personnalisé, et colle-la.

Aucun port n'est ouvert sur Internet, quel que soit le tunnel choisi.

## Au quotidien

Dans le dossier `~/messages-mcp` :

| Commande | Ce qu'elle fait |
|---|---|
| `./messages.sh exclure` | liste numérotée de tes conversations, tape les numéros à exclure |
| `./messages.sh exclus` | ce qui est exclu, et par quelle règle |
| `./messages.sh url` | réaffiche l'adresse à coller dans Claude |
| `./messages.sh statut` | l'état des services |
| `./messages.sh logs` | ce qui se passe en direct |
| `./messages.sh whatsapp` | relier WhatsApp de nouveau (nouveau QR code) |
| `./messages.sh discord` | brancher ou changer le bot Discord |
| `./messages.sh arreter` | tout arrêter |

Pour mettre à jour : recolle la même ligne `curl`. Tes réglages, tes exclusions et ta session WhatsApp sont gardés.

## Ce que Claude peut faire avec

- **Messages récents :** ce qui est arrivé depuis X heures, regroupé par conversation.
- **Recherche :** plein texte, accents ignorés, par source, conversation, expéditeur ou dates.
- **Lire une conversation :** par son nom, les derniers messages ou une période.
- **Contexte :** les messages autour d'un résultat de recherche.
- **Liste des conversations** et **état des sources**.

Exemples : « qu'est-ce que j'ai raté sur WhatsApp depuis hier ? », « retrouve ce que Marc a dit sur le devis ».

## Bon à savoir

**WhatsApp**
- Après la liaison, WhatsApp envoie une partie de ton historique (ton téléphone décide combien). Lance `./messages.sh exclure` quelques minutes après pour faire le tri.
- Le serveur ne te met pas « en ligne ».
- Si ton téléphone reste hors ligne plus de 14 jours, WhatsApp délie l'appareil : `./messages.sh whatsapp` pour le relier.
- C'est une connexion non officielle (bibliothèque Baileys). Le risque de blocage est faible en lecture seule, mais il existe.

**Discord**
- Le bot ne peut être ajouté que sur les serveurs où tu as le droit « Gérer le serveur ». Pour les autres, un admin doit l'inviter.
- Les membres voient le bot dans la liste. Il lit les salons qu'il a le droit de voir (donne-lui le rôle pour un salon privé).
- Au démarrage il récupère jusqu'à 1000 messages par salon, puis tout en direct.

**Exclusions**, dans `config/config.yaml` si tu préfères l'éditer à la main (pris en compte en 3 secondes) :

```yaml
exclude:
  whatsapp:
    - "+33 6 12 34 56 78"          # une personne, par son numéro
    - "contains:famille"           # toute conversation dont le nom contient "famille"
  discord:
    - "guild:Nom du serveur"       # tout un serveur (nom ou id)
    - "channel:staff-prive"        # un salon (nom ou id)
```

Pour une conversation vraiment privée, préfère un numéro à un nom : le nom d'une nouvelle conversation n'est pas toujours connu dès son premier message.

**Sécurité**
- L'adresse du connecteur contient un jeton secret : elle donne accès à tous tes messages non exclus. Ne la partage pas.
- Pour changer le jeton : vide la ligne `MCP_TOKEN=` dans `.env`, relance `bash install.sh`, puis recolle la nouvelle adresse dans Claude.
- Après 20 essais ratés en 15 minutes, une adresse IP est bloquée 15 minutes.
- Les messages sont stockés seulement sur ton serveur. Quand Claude en lit, ces extraits passent par le tunnel puis par Claude, comme pour n'importe quel connecteur.
- Le dossier `data/` contient tout (la base et la session WhatsApp). Ne le partage pas.

**Pour Claude Code**, l'en-tête marche aussi au lieu du jeton dans l'adresse :

```bash
claude mcp add --transport http messages https://TON_ADRESSE/mcp --header "Authorization: Bearer TON_MCP_TOKEN"
```
