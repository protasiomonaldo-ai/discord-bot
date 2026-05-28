# Discord OAuth Bot — Railway Deploy

Bot Discord con OAuth2 (guilds.join), database PostgreSQL e sito web integrato.

## File inclusi

| File | Descrizione |
|------|-------------|
| `bot.js` | **TUTTO** — bot, web server OAuth2, database |
| `package.json` | Dipendenze Node.js |
| `Dockerfile` | Per Railway |
| `railway.json` | Config Railway |
| `.env.example` | Variabili d'ambiente da configurare |

---

## Deploy su Railway (passo per passo)

### 1. Crea account Railway
- Vai su [railway.app](https://railway.app) e registrati

### 2. Aggiungi un database PostgreSQL
- Dashboard → New Project → Add PostgreSQL
- Railway ti darà automaticamente `DATABASE_URL`

### 3. Carica i file del bot
- New Project → Deploy from GitHub (consigliato)  
  oppure  
- Carica questa cartella come repository GitHub, poi collegala

### 4. Imposta le variabili d'ambiente
In Railway → Settings → Variables, aggiungi:

```
DISCORD_BOT_TOKEN      = (dal Developer Portal → Bot → Token)
DISCORD_CLIENT_ID      = (dal Developer Portal → General Information → Application ID)
DISCORD_CLIENT_SECRET  = (dal Developer Portal → OAuth2 → Client Secret)
DATABASE_URL           = (Railway lo aggiunge automaticamente col plugin PostgreSQL)
BASE_URL               = https://tuo-progetto.up.railway.app
```

### 5. Imposta il Redirect URI su Discord
- Vai su [discord.com/developers](https://discord.com/developers/applications)
- Apri la tua app → OAuth2 → Redirects
- Aggiungi: `https://tuo-progetto.up.railway.app/callback`

### 6. Invita il bot nel tuo server
Usa `!invite` oppure costruisci il link:
```
https://discord.com/api/oauth2/authorize?client_id=TUO_CLIENT_ID&permissions=268435456&scope=bot%20applications.commands
```

---

## Comandi Bot

| Comando | Descrizione |
|---------|-------------|
| `!get_token` | Link OAuth2 per autorizzare un utente |
| `!auth <code>` | Completa OAuth con il codice ricevuto |
| `!auth_token <token>` | Autentica con token Discord (solo in DM) |
| `!list_users` | Lista utenti autorizzati nel DB |
| `!check_tokens` | Controlla validità di tutti i token |
| `!djoin <server_id>` | Aggiunge TUTTI gli utenti al server |
| `!servers` | Lista server dove è presente il bot |
| `!invite` | Link per invitare il bot |
| `!leave <server_id>` | Il bot esce da un server |
| `!set_whitelist <server_id>` | Comandi attivi solo in quel server |
| `!set_whitelist off` | Disattiva la whitelist |
| `!help` | Mostra tutti i comandi |
| `!token_help` | Guida autenticazione via token |

Tutti i comandi funzionano anche come `/slash commands`!

---

## Sito Web

Il bot include un sito web automatico con:
- `/` → Pagina di stato con contatore utenti
- `/auth` → Redirect alla pagina OAuth Discord
- `/callback` → Gestisce il ritorno dopo OAuth
- `/api/users` → API JSON lista utenti
- `/api/stats` → API JSON statistiche

---

## Flusso OAuth2

1. Condividi il link `/auth` con gli utenti
2. L'utente clicca, viene mandato su Discord
3. Discord chiede il permesso `guilds.join`
4. Dopo l'OK, viene salvato nel database
5. Ora puoi usare `!djoin <server_id>` per aggiungerli
