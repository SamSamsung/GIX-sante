# 6. Intégration dans le système d'information interne

> L'application cible est **100 % hébergée et opérée en interne** par l'entreprise : hébergeur, base de données, authentification et moteur d'IA. Les intégrations externes (Vercel, API Claude) servent **uniquement à la prévisualisation temporaire du prototype** avant mise en service interne.

L'application expose des points de branchement isolés ; le moteur métier (`packages/core`) et la PWA (`apps/web`) n'ont pas à être modifiés.

## 6.1 Hébergement interne & temps réel (`Dockerfile`, `apps/api/src/server.ts`)

- L'image Docker unique sert à la fois l'API (`/api/*`) et la PWA compilée (`GIX_WEB_DIR=/app/apps/web/dist`) depuis le même domaine interne, sans CORS ni dépendance à un hébergeur cloud tiers.
- En production (`NODE_ENV=production`), le CORS est automatiquement restreint à l'origine définie dans `GIX_PUBLIC_URL`, des en-têtes de sécurité HTTP sont ajoutés, et les mutations sont validées par schéma Zod (`apps/api/src/schemas.ts`).
- Les mises à jour Doc ↔ opérateur passent par **Server-Sent Events** (`GET /api/events`), scopés par utilisateur/rôle, sans polling inutile.

## 6.2 Stockage interne (`apps/api/src/persistence.ts`)

L'API travaille sur un objet `DataStore` (structure dans `packages/core/src/store.ts` et `types.ts`). Il suffit d'implémenter :

```ts
export interface StoreAdapter {
  load(): Promise<DataStore | null>;      // au démarrage
  save(store: DataStore): Promise<void>;  // après chaque écriture (et flush gracieux sur SIGTERM)
}
```

- **Fourni** : `JsonFileStore`, un fichier JSON écrit de façon atomique et sérialisée, activé par `GIX_DATA_FILE=/data/gix-store.json`. Il sert de référence et de test.
- **À brancher en production** : l'adaptateur de la base interne (PostgreSQL HDS, SQL Server…). Une table par entité (`users`, `profiles`, `devices`, `calibrations`, `sleeps`, `dailies`, `activities`, `meals`, `hydration`, `checkins`, `injuries`, `plans`, `completions`, `events`, `calendar`, `weights`, `audit`, `access_log`, `normalization`, `seen`, `doc_seen`), avec les champs de `types.ts`.
- **Pour aller plus loin** : remplacer le `DataStore` en mémoire par des requêtes directes ; toutes les lectures passent déjà par `buildContext`, `getHistory`, `docOverview`, etc.

**Règles à conserver côté base :**
- les mesures des capteurs sont stockées **brutes**, une ligne par appareil (`docs/05`) ;
- les journaux (`audit` et `access_log`) sont en **écriture seule** ;
- chiffrement au repos et sauvegardes conformes HDS.

## 6.3 Authentification interne (`apps/api/src/auth.ts`)

Deux modes, choisis par `GIX_AUTH` :
- **`demo`** (tests locaux uniquement) : choix d'un profil de démonstration, jetons HMAC signés.
- **`proxy`** (production interne) : l'authentification est faite **en amont par le SSO interne** (Keycloak, ADFS, LDAP, carte agent…) placé en reverse proxy devant l'API. Le proxy transmet l'identité dans des en-têtes de confiance :
  - `X-Auth-User` : identifiant interne (`users.id`) ;
  - `X-Auth-Role` : `operator`, `doc` ou `chief` ;
  - `X-Proxy-Secret` (recommandé via `GIX_PROXY_SECRET`) : secret partagé prouvant que la requête vient bien du reverse proxy interne.

**Impératif en mode `proxy`** : l'API ne doit être joignable **que** par le proxy (réseau interne, pare-feu). L'authentification forte (MFA) du staff santé se configure dans le SSO. Les flux `calendar.ics` et SSE utilisent des jetons dédiés à périmètre restreint (`issueScopedToken`), jamais le jeton de session principal.

**Contrôle d'accès** : il reste dans l'application (`packages/core/src/access.ts`), avec vérification du consentement actif **et** du périmètre granulaire (`consent.scope`).

## 6.4 IA interne (`packages/ai/src/index.ts`)

L'analyse des repas (reconnaissance photo/texte puis calcul des macros) se branche directement sur l'IA interne de l'entreprise, **sans aucune donnée sortant vers un fournisseur tiers** :

1. **Par configuration (passerelle OpenAI-compatible interne : vLLM, Ollama, LiteLLM, TGI…)** :
   - `GIX_AI_PROVIDER=internal`
   - `GIX_AI_BASE_URL=http://ai-gateway.interne/v1`
   - `GIX_AI_MODEL=...` (ou `GIX_AI_MODEL_RECOGNIZE` / `GIX_AI_MODEL_NUTRITION` pour séparer vision et macros)
   - `GIX_AI_API_KEY=...` (optionnel)
2. **Par adaptateur programmatique** : appeler `setMealAiProvider(provider)` au démarrage du serveur avec une implémentation de `MealAiProvider` (au même titre que `StoreAdapter` pour la base).
3. **Mode 100 % hors-ligne (`GIX_AI_PROVIDER=none`)** : bloque tout appel externe et utilise la table nutritionnelle locale interne (`FOOD_DB` dans `packages/core/src/nutrition.ts`).

> Aucun DPA avec un éditeur IA externe n'est requis dès lors que `GIX_AI_PROVIDER=internal` ou `none` est actif.

## 6.5 Coffre de secrets & webhooks (`apps/api/src/vault.ts`, `queue.ts`)

- **`Vault`** : `EncryptedVault` (AES-256-GCM sur `GIX_VAULT_FILE`) isole les jetons OAuth capteurs hors de la base santé ; remplaçable par le HSM / Vault / KMS interne en gardant l'interface `Vault`.
- **Webhooks génériques** : protégés par `GIX_WEBHOOK_SECRET` (en-tête `X-Webhook-Secret`) ; webhooks Garmin entreprise protégés par `GARMIN_WEBHOOK_TOKEN`.
- **Notifications app fermée** : serveur Web Push interne (clés VAPID) à brancher ultérieurement.
