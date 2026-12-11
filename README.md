# node-resilient-client

Un client TypeScript qui combine plusieurs mécanismes de résilience pour
exécuter des opérations asynchrones face aux erreurs temporaires et à la
saturation.

> 📌 Le dépôt est actuellement privé (`"private": true`). Les exemples
> d’installation ci-dessous concernent le travail depuis le dépôt, pas une
> installation depuis le registre npm.

## 🇫🇷 Français

### Fonctionnalités

Le client résilient compose trois mécanismes autour d’une callback :

- **Retry** — relance les erreurs considérées comme temporaires, avec un
  timeout par tentative et un backoff.
- **Circuit breaker** — coupe temporairement les appels lorsque les échecs
  s’accumulent, puis autorise des sondes de reprise.
- **Bulkhead** — limite les opérations simultanées et borne la file d’attente.

Deux utilitaires sont également implémentés séparément :

- **Rate limiter** — propose quatre algorithmes de limitation de débit.
- **Request coalescer** — partage la promesse d’une requête identique déjà en
  cours.

⚠️ Le rate limiter et le request coalescer ne sont pas intégrés aux clients
résilients et ne sont pas exportés depuis le point d’entrée `src/index.ts`.

### Combiner les patterns

Deux stratégies sont disponibles :

| Client | Composition | Comportement |
| --- | --- | --- |
| `LogicalOperationResilientClient` | Circuit breaker autour du retry | Le circuit observe le résultat final de l’opération. Une erreur temporaire récupérée par un retry n’est pas comptée comme un échec final. |
| `PerAttemptResilientClient` | Circuit breaker dans le retry | Le circuit observe chaque tentative et peut s’ouvrir avant que la séquence de retry soit terminée. |

Dans les deux cas, le bulkhead protège l’exécution de la callback. Le timeout
de tentative couvre aussi l’attente d’une place dans le bulkhead.

### Algorithmes

#### Retry

- `maxAttempts` inclut la première tentative.
- Le backoff exponentiel est plafonné :
  `min(initialDelay × factor^(tentative − 1), maxDelay)`.
- Les stratégies de jitter disponibles sont `none`, `full`, `equal` et
  `decorrelate`.
- Sur une réponse 429 ou 503, un en-tête `Retry-After` valide (secondes ou
  date HTTP) remplace le délai calculé, sans jitter. Il est ignoré pour les
  autres statuts. Si le délai demandé dépasse `maxDelay`, le retry est
  abandonné : l’appelant reçoit l’erreur d’origine, dont `retryAfterMs` indique
  le délai demandé pour pouvoir replanifier. La réponse est retrouvée dans une
  `HttpResponseError` levée par la callback, ou dans `new Error(message, {
  cause: response })`.
- Les erreurs réseau temporaires (`ETIMEDOUT`, `ECONNRESET`, `ECONNREFUSED`,
  `EPIPE`, `ENOTFOUND`, `ENETUNREACH`, `EAI_AGAIN`) et les réponses HTTP 408,
  429, 500, 502, 503 et 504 sont retryables par défaut.

Valeurs par défaut : 3 tentatives, délai initial de 1 000 ms, délai maximal de
30 000 ms, facteur 2, jitter `full` et timeout de 3 000 ms par tentative.

#### Circuit breaker

Le circuit suit les états `closed`, `open` et `half-open`. Après le nombre
d’échecs configuré, il s’ouvre; après `resetTimeout`, il passe en
`half-open` et laisse passer un nombre limité de sondes. Un échec de sonde
rouvre le circuit, tandis que le nombre requis de succès le referme.

Une sonde qui échoue avec une erreur qui n’est pas une panne (404, erreur de
validation, annulation, bulkhead plein) rend son créneau sans rouvrir le
circuit. Seules les sondes font évoluer l’état `half-open` : un appel lent
lancé avant l’ouverture est ignoré. Une sonde qui ne se termine jamais bloque
le circuit en `half-open` : la callback doit donc respecter l’`AbortSignal`
qu’elle reçoit.

Valeurs par défaut : seuil d’échec de 1, réinitialisation après 30 000 ms et
1 requête de sonde en état `half-open`.

#### Bulkhead

Le bulkhead se comporte comme un sémaphore : il plafonne le nombre
d’opérations concurrentes et maintient une file d’attente bornée. La
saturation de cette file, le dépassement du délai d’acquisition ou
l’annulation produisent des erreurs dédiées.

Valeurs par défaut : 10 opérations simultanées, 20 en attente et délai
d’acquisition maximal de 10 000 ms.

#### Rate limiter (utilitaire autonome)

Les quatre algorithmes disponibles sont :

1. **Fixed window** — compte les appels dans des fenêtres de temps fixes.
2. **Sliding window log** — conserve les instants des appels pour appliquer
   une fenêtre glissante exacte.
3. **Sliding window counter** — estime le débit de la fenêtre courante en
   pondérant le compteur de la fenêtre précédente.
4. **Token bucket** — consomme des jetons et les recharge au fil du temps,
   permettant des rafales limitées par la capacité du bucket.

Par défaut, les algorithmes à fenêtre autorisent 100 requêtes par minute; le
token bucket a une capacité de 10 jetons et recharge 1 jeton par seconde.
L’API indique si la requête est autorisée et le quota restant, ainsi que des
informations de réinitialisation ou d’attente selon l’algorithme.

#### Request coalescer (utilitaire autonome)

`RequestCoalescer.get(key, fn)` réutilise la promesse en cours pour une même
clé. L’entrée est supprimée après résolution comme après rejet : une
exécution ultérieure peut donc réessayer l’opération.

### Utilisation

```ts
import {
  HttpResponseError,
  LogicalOperationResilientClient,
} from "node-resilient-client";

const client = new LogicalOperationResilientClient({
  retryOptions: { maxAttempts: 3 },
  circuitBreakerOptions: { failureThreshold: 2 },
  bulkheadOptions: {},
});
const abortController = new AbortController();

const result = await client.execute(
  async ({ signal }) => {
    const response = await fetch("https://example.com/data", { signal });
    if (!response.ok) throw new HttpResponseError(response);
    return response.json();
  },
  { cancelSignal: abortController.signal },
);
```

La callback reçoit un `AbortSignal` et doit le transmettre à l’opération
concernée pour que celle-ci puisse être annulée. Le client accepte un
`cancelSignal` fourni par l’appelant; il ne crée pas de deadline globale
automatique. Le timeout par tentative est distinct de ce signal d’annulation.

Si la callback ignore son signal, le client n’attend pas sa fin : il rejette
dès l’échéance du timeout de tentative (`CustomTimeoutError`, rejouée) ou dès
l’annulation par l’appelant. Le travail orphelin continue en arrière-plan :
son résultat tardif est ignoré, et le permis du bulkhead reste pris jusqu’à sa
vraie fin, car la ressource distante est encore occupée.

### Erreurs

Toutes les erreurs rejetées par le client sont des `ResilienceError`. Elles
exposent `code`, `message`, `isRetryable`, `isCircuitBreakerFailure`,
`httpStatus` (statut HTTP d’origine, ou `null`) et `cause` (erreur d’origine).

Les erreurs produites par le client lui-même ont chacune une sous-classe
(`instanceof` possible). Leur comportement est décrit dans une table unique,
`RESILIENCE_ERROR_DEFINITIONS` :

| Classe | `code` | Rejouable | Compte pour le disjoncteur |
| --- | --- | --- | --- |
| `CustomTimeoutError` | `ERR_ATTEMPT_TIMEOUT` | oui | oui |
| `GlobalTimeoutError` | `ERR_OPERATION_TIMEOUT` | non | non |
| `CircuitBreakerOpenError` | `ERR_CIRCUIT_BREAKER_OPEN` | non | non |
| `CircuitBreakerHalfOpenError` | `ERR_CIRCUIT_BREAKER_HALF_OPEN` | non | non |
| `BulkheadRejectedError` | `ERR_BULKHEAD_REJECTED` | non | non |
| `BulkheadTimeoutError` | `ERR_BULKHEAD_TIMED_OUT` | non | non |
| `BulkheadAcquisitionAbortedError` | `ERR_BULKHEAD_ACQUISITION_ABORTED` | non | non |

Les erreurs levées par la callback sont converties par `ErrorClassifier`,
partagé par le retry et le circuit breaker d’un même client. Une erreur est
rejouable, et compte pour le disjoncteur, si son statut HTTP fait partie des
statuts rejouables, ou si `cause.code` fait partie des codes système
rejouables (listes par défaut complétées par `retryableStatusCodes` et
`retryableErrors`). Sinon, elle n’est pas rejouée et reste neutre pour le
disjoncteur. Son `code` vaut alors le `statusText` HTTP, ou
`ERR_UNEXPECTED_ERROR`.

Les erreurs de configuration héritent de `InvalidOptionError` (`code` :
`INVALID_RETRY_OPTION`, `INVALID_CIRCUIT_BREAKER_OPTION`,
`INVALID_BULKHEAD_OPTION`, `INVALID_RATE_LIMITER_OPTION`).

### Réponses HTTP

La manière recommandée de signaler une réponse HTTP en erreur est de lever une
`HttpResponseError`. Elle copie `status`, `statusText`, `headers` et `url`, puis
libère le body pour rendre la connexion. Pour exploiter le body d’erreur, il
faut donc le lire **avant** de construire l’erreur. L’ancienne forme
`new Error(message, { cause: response })` reste reconnue.

Si la callback **renvoie** une `Response` au lieu de lever une erreur :

- un statut rejouable ou compté comme panne (503, 429…) est transformé en
  `HttpResponseError` : la requête est rejouée et le disjoncteur compte une
  panne ;
- tout autre statut (200, 404…) est renvoyé tel quel, body intact.

Pour un résultat métier en échec (par exemple une réponse 200
`{ ok: false }`), l’option `inspectResult` renvoie l’erreur à lever, ou `null` :

```ts
const client = new LogicalOperationResilientClient({
  retryOptions: {},
  circuitBreakerOptions: {},
  bulkheadOptions: {},
  inspectResult: (result) =>
    isBusy(result) ? new Error("busy", { cause: { code: "ECONNRESET" } }) : null,
});
```

Avec axios, il suffit d’un adaptateur dans la callback :

```ts
async ({ signal }) => {
  try {
    return (await axios.get(url, { signal })).data;
  } catch (error) {
    if (axios.isAxiosError(error) && error.response) {
      throw new HttpResponseError(
        new Response(null, {
          status: error.response.status,
          statusText: error.response.statusText,
          headers: error.response.headers as HeadersInit,
        }),
      );
    }
    throw error;
  }
};
```

Limites : si la callback renvoie `response.json()` sans vérifier
`response.ok`, le statut est perdu avant d’atteindre le client. Une erreur que
le classifieur ne reconnaît pas n’est ni rejouée ni comptée comme panne.

### Journalisation

Le client n’écrit aucun log par défaut. Pour suivre son activité, injectez
votre propre logger via l’option `logger`. Il doit respecter l’interface
`Logger` (exportée comme type) :

```ts
interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}
```

Un logger winston ou `console` convient tel quel :

```ts
const client = new LogicalOperationResilientClient({
  retryOptions: {},
  circuitBreakerOptions: {},
  bulkheadOptions: {},
  logger: console, // ou winston.createLogger({ ... })
});
```

pino attend les métadonnées en premier argument ; un adaptateur suffit :

```ts
const logger: Logger = {
  debug: (message, meta) => pinoLogger.debug(meta ?? {}, message),
  info: (message, meta) => pinoLogger.info(meta ?? {}, message),
  warn: (message, meta) => pinoLogger.warn(meta ?? {}, message),
  error: (message, meta) => pinoLogger.error(meta ?? {}, message),
};
```

Messages émis : transitions du circuit breaker (`debug`), erreurs observées par
le circuit breaker (`error`, avec l’erreur d’origine dans `meta.error`) et,
après `connect()`, métriques du client toutes les 10 secondes (`debug`).
`CircuitBreaker`, `Bulkhead` et `BulkheadRegistry` acceptent aussi un logger
en dernier argument de leur constructeur.

### Développement

```sh
npm install
npm run build
npm test
npm run lint
```

Les tests couvrent le retry, le circuit breaker, le bulkhead, le rate limiter,
le request coalescer et la gestion des erreurs.

---

## 🇬🇧 English

### Features

The resilient client composes three mechanisms around a callback:

- **Retry** — retries errors classified as transient, with a per-attempt
  timeout and backoff.
- **Circuit breaker** — temporarily stops calls when failures accumulate,
  then allows recovery probes.
- **Bulkhead** — limits concurrent operations and bounds the waiting queue.

Two additional utilities are implemented separately:

- **Rate limiter** — provides four rate-limiting algorithms.
- **Request coalescer** — shares the promise of an identical request that is
  already in flight.

⚠️ The rate limiter and request coalescer are not wired into the resilient
clients and are not exported from the `src/index.ts` entry point.

### Composing the patterns

Two strategies are available:

| Client | Composition | Behavior |
| --- | --- | --- |
| `LogicalOperationResilientClient` | Circuit breaker around retry | The circuit observes the final operation result. A transient error recovered by a retry does not count as a final failure. |
| `PerAttemptResilientClient` | Circuit breaker inside retry | The circuit observes each attempt and may open before the retry sequence is complete. |

In both strategies, the bulkhead protects callback execution. The
per-attempt timeout also covers waiting for a bulkhead permit.

### Algorithms

#### Retry

- `maxAttempts` includes the first attempt.
- Exponential backoff is capped:
  `min(initialDelay × factor^(attempt − 1), maxDelay)`.
- Available jitter strategies are `none`, `full`, `equal`, and `decorrelate`.
- On a 429 or 503 response, a valid `Retry-After` header (seconds or HTTP
  date) replaces the calculated delay, without jitter. It is ignored for other
  statuses. If the requested delay exceeds `maxDelay`, retrying is abandoned:
  the caller receives the original error, whose `retryAfterMs` holds the
  requested delay so the call can be rescheduled. The response is found in an
  `HttpResponseError` thrown by the callback, or in `new Error(message, {
  cause: response })`.
- Transient network errors (`ETIMEDOUT`, `ECONNRESET`, `ECONNREFUSED`, `EPIPE`,
  `ENOTFOUND`, `ENETUNREACH`, `EAI_AGAIN`) and HTTP responses 408, 429, 500,
  502, 503, and 504 are retryable by default.

Defaults: 3 attempts, 1,000 ms initial delay, 30,000 ms maximum delay, factor
2, `full` jitter, and a 3,000 ms timeout per attempt.

#### Circuit breaker

The circuit uses the `closed`, `open`, and `half-open` states. After the
configured number of failures, it opens; after `resetTimeout`, it moves to
`half-open` and allows a limited number of probes. A failed probe reopens the
circuit, while the required number of successful probes closes it.

A probe that fails with an error that is not an outage (404, validation
error, cancellation, full bulkhead) releases its slot without reopening the
circuit. Only probes change the `half-open` state: a slow call started before
the circuit opened is ignored. A probe that never settles keeps the circuit
stuck in `half-open`, so the callback must honor the `AbortSignal` it
receives.

Defaults: failure threshold of 1, reset after 30,000 ms, and 1 probe request
in the `half-open` state.

#### Bulkhead

The bulkhead acts as a semaphore: it caps concurrent operations and keeps a
bounded waiting queue. A full queue, acquisition timeout, or cancellation
results in a dedicated error.

Defaults: 10 concurrent operations, 20 queued operations, and a maximum
acquisition wait of 10,000 ms.

#### Rate limiter (standalone utility)

Four algorithms are available:

1. **Fixed window** — counts calls in fixed time windows.
2. **Sliding window log** — stores call timestamps to enforce an exact
   rolling window.
3. **Sliding window counter** — estimates the current window's rate by
   weighting the previous window's counter.
4. **Token bucket** — consumes tokens and replenishes them over time, allowing
   bursts bounded by the bucket capacity.

By default, the window-based algorithms allow 100 requests per minute; the
token bucket has a capacity of 10 tokens and replenishes 1 token per second.
The API reports whether a request is allowed and the remaining quota, along
with reset or wait information depending on the algorithm.

#### Request coalescer (standalone utility)

`RequestCoalescer.get(key, fn)` reuses the in-flight promise for the same key.
The entry is removed after either resolution or rejection, so a later call
can retry the operation.

### Usage

```ts
import {
  HttpResponseError,
  LogicalOperationResilientClient,
} from "node-resilient-client";

const client = new LogicalOperationResilientClient({
  retryOptions: { maxAttempts: 3 },
  circuitBreakerOptions: { failureThreshold: 2 },
  bulkheadOptions: {},
});
const abortController = new AbortController();

const result = await client.execute(
  async ({ signal }) => {
    const response = await fetch("https://example.com/data", { signal });
    if (!response.ok) throw new HttpResponseError(response);
    return response.json();
  },
  { cancelSignal: abortController.signal },
);
```

The callback receives an `AbortSignal` and should pass it to the underlying
operation for cancellation to work. The client accepts a caller-provided
`cancelSignal`; it does not create an automatic global deadline. The
per-attempt timeout is distinct from this cancellation signal.

If the callback ignores its signal, the client does not wait for it to finish:
it rejects as soon as the per-attempt timeout expires (`CustomTimeoutError`,
retried) or the caller cancels. The orphaned work keeps running in the
background: its late result is ignored, and its bulkhead permit stays taken
until it actually ends, because the remote resource is still busy.

### Errors

Every error rejected by the client is a `ResilienceError`. It exposes `code`,
`message`, `isRetryable`, `isCircuitBreakerFailure`, `httpStatus` (the original
HTTP status, or `null`) and `cause` (the original error).

Errors produced by the client itself each have a subclass (`instanceof` works).
Their behavior is described in a single table, `RESILIENCE_ERROR_DEFINITIONS`:

| Class | `code` | Retryable | Circuit breaker failure |
| --- | --- | --- | --- |
| `CustomTimeoutError` | `ERR_ATTEMPT_TIMEOUT` | yes | yes |
| `GlobalTimeoutError` | `ERR_OPERATION_TIMEOUT` | no | no |
| `CircuitBreakerOpenError` | `ERR_CIRCUIT_BREAKER_OPEN` | no | no |
| `CircuitBreakerHalfOpenError` | `ERR_CIRCUIT_BREAKER_HALF_OPEN` | no | no |
| `BulkheadRejectedError` | `ERR_BULKHEAD_REJECTED` | no | no |
| `BulkheadTimeoutError` | `ERR_BULKHEAD_TIMED_OUT` | no | no |
| `BulkheadAcquisitionAbortedError` | `ERR_BULKHEAD_ACQUISITION_ABORTED` | no | no |

Errors thrown by the callback are converted by `ErrorClassifier`, shared by the
retry and the circuit breaker of a client. An error is retryable, and counts
as a circuit breaker failure, when its HTTP status is a retryable status or
when `cause.code` is a retryable system code (default lists extended with
`retryableStatusCodes` and `retryableErrors`). Otherwise it is not retried and
is neutral for the circuit breaker; its `code` is then the HTTP `statusText`,
or `ERR_UNEXPECTED_ERROR`.

Configuration errors extend `InvalidOptionError` (`code`:
`INVALID_RETRY_OPTION`, `INVALID_CIRCUIT_BREAKER_OPTION`,
`INVALID_BULKHEAD_OPTION`, `INVALID_RATE_LIMITER_OPTION`).

### HTTP responses

The recommended way to report an HTTP error response is to throw an
`HttpResponseError`. It copies `status`, `statusText`, `headers` and `url`,
then releases the body so the connection can be reused: read the error body
**before** building the error if you need it. The former
`new Error(message, { cause: response })` form is still recognized.

When the callback **returns** a `Response` instead of throwing:

- a retryable or failure status (503, 429…) becomes an `HttpResponseError`:
  the request is retried and the circuit breaker counts a failure;
- any other status (200, 404…) is returned unchanged, body intact.

For a failed business result (for example a 200 `{ ok: false }` response), the
`inspectResult` option returns the error to throw, or `null`:

```ts
const client = new LogicalOperationResilientClient({
  retryOptions: {},
  circuitBreakerOptions: {},
  bulkheadOptions: {},
  inspectResult: (result) =>
    isBusy(result) ? new Error("busy", { cause: { code: "ECONNRESET" } }) : null,
});
```

With axios, an adapter in the callback is enough:

```ts
async ({ signal }) => {
  try {
    return (await axios.get(url, { signal })).data;
  } catch (error) {
    if (axios.isAxiosError(error) && error.response) {
      throw new HttpResponseError(
        new Response(null, {
          status: error.response.status,
          statusText: error.response.statusText,
          headers: error.response.headers as HeadersInit,
        }),
      );
    }
    throw error;
  }
};
```

Limits: if the callback returns `response.json()` without checking
`response.ok`, the status is lost before reaching the client. An error the
classifier does not recognize is neither retried nor counted as a failure.

### Logging

The client writes no logs by default. To observe it, inject your own logger
through the `logger` option. It must match the `Logger` interface (exported as
a type):

```ts
interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}
```

A winston logger or `console` works as is:

```ts
const client = new LogicalOperationResilientClient({
  retryOptions: {},
  circuitBreakerOptions: {},
  bulkheadOptions: {},
  logger: console, // or winston.createLogger({ ... })
});
```

pino expects metadata first; a small adapter is enough:

```ts
const logger: Logger = {
  debug: (message, meta) => pinoLogger.debug(meta ?? {}, message),
  info: (message, meta) => pinoLogger.info(meta ?? {}, message),
  warn: (message, meta) => pinoLogger.warn(meta ?? {}, message),
  error: (message, meta) => pinoLogger.error(meta ?? {}, message),
};
```

Emitted messages: circuit breaker transitions (`debug`), errors observed by the
circuit breaker (`error`, with the original error in `meta.error`) and, after
`connect()`, client metrics every 10 seconds (`debug`). `CircuitBreaker`,
`Bulkhead` and `BulkheadRegistry` also accept a logger as the last constructor
argument.

### Development

```sh
npm install
npm run build
npm test
npm run lint
```

Tests cover retry, circuit breaker, bulkhead, rate limiter, request
coalescing, and error handling.