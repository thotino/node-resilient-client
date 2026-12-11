Le but est de construire un client en utilisant les patterns de résilience suivants:
* Retry
* Circuit-breaker
* Bulkhead
* Rate-limiter

Le client est entièrement configurable, gère les réessaies, protège ses ressources. Il prends en entrée une callback et retourne un résultat ou une erreur.
## Exigences fonctionnelles
* Exécution de la callback dans un délai prédéfini (timeout global)
* Réessaie de l'exécution de la callback en cas d'erreur de type Timeout
* Chaque essaie est limité dans le temps
* Gestion de l'indisponibilité du serveur distant (ouverture du circuit breaker)
* Gestion des requêtes identiques simultanées (via une calescence des requêtes)
## Exigences non fonctionnelles
# DECISIONS ARCHITECTURALES
## Retry
Le pattern de retry contrôle le timeout de chaque tentative. Et les timeouts sont rejoués.

Si `retry-after` est plus long que `maxDelay`, mieux vaut abandonner le retry. Le maxDelay est une sorte de SLA que je passe avec mon client.

* Ajouter un timeout global au niveau de la requête métier: il s'agit d'une deadline qui encadre l'ensemble de la requête métier et ne pas être confondu avec le timeout par tentative de retry.
Ce timeout global garantit que la requête métier respecte une écheance maximale.

* Décider quelles erreurs sont rejouables et lesquelles ouvrent le disjoncteur


Les erreurs rejouables sont:
* les timeouts métiers,
* les erreurs réseau temporaire (ECONNREFUSED, ECONNRESET)
* les erreurs 408
* les erreurs 429
* les erreurs HTTP 500, 
* les erreurs HTTP 502, 503, 504
Les erreurs à ne pas réessayer:
* les erreurs HTTP 400, 401, 403, 404, 409, 422
Le signal de timeout global et celui de la tentative sont combinés. Ainsi chaque requête peut être annulé par l'un ou l'autre des deux signaux.
## Classification des erreurs
La classification est centralisée dans `ErrorClassifier`. Une seule instance, construite par le Retry à partir de `retryableErrors` et `retryableStatusCodes`, est partagée avec le CircuitBreaker du même client. Les deux patterns prennent donc toujours la même décision sur une même erreur.

Le comportement des erreurs produites par le client est décrit dans une table unique, `RESILIENCE_ERROR_DEFINITIONS` (`errors/ResilienceError.ts`).

Une réponse HTTP en erreur est signalée par une `HttpResponseError` levée par la callback. Si la callback renvoie une `Response` dont le statut est rejouable ou compté comme panne, le client la transforme lui-même en `HttpResponseError` (`ResultInspector`), pour que le disjoncteur ne compte pas un faux succès. L'option `inspectResult` couvre les résultats métier en échec.

## Circuit breaker
Décider quelles erreurs déclenchent l'ouverture du disjoncteur.
Traiter le problème de la concurrence si plusieurs requêtes arrivent au moment où le circuit est ouvvert. J'utilise une coalescence de requêtes mais au niveau du client et non pas au niveau du circuit breaker.

### Cycle de vie des sondes half-open

```text
                 failures >= failureThreshold
   ┌────────┐ ─────────────────────────────────▶ ┌────────┐
   │ CLOSED │                                    │  OPEN  │
   └────────┘ ◀──────┐                ┌───────── └────────┘
                     │                │   resetTimeout écoulé
  halfOpenRequests   │                │   (au prochain appel)
  sondes réussies    │                ▼
                  ┌──────────────────────┐
                  │      HALF_OPEN       │── 1 sonde en panne ──▶ OPEN
                  │ (halfOpenRequests    │
                  │  créneaux de sonde)  │◀─ sonde neutre : créneau rendu
                  └──────────────────────┘
```

Une **sonde** est un appel lancé alors que le circuit est en `half-open`. Elle occupe un créneau parmi les `halfOpenRequests` disponibles. Les appels en surplus reçoivent `CircuitBreakerHalfOpenError`.

| Issue de la sonde | Critère | Effet |
| --- | --- | --- |
| Succès | `fn` résout | compte vers la fermeture ; `CLOSED` après `halfOpenRequests` succès |
| Panne | `isCircuitBreakerFailure = true` (timeout, 5xx rejouables, erreurs réseau) | retour immédiat en `OPEN` |
| Neutre | `isCircuitBreakerFailure = false` (404, 400, `TypeError`, annulation, bulkhead plein) | le créneau est rendu, le circuit reste `half-open` |

Règles :
* Seules les sondes font évoluer l'état `half-open`, et seulement si le circuit est encore `half-open` quand elles se terminent.
* Un appel ordinaire (lancé en `closed`) ne compte que si le circuit est encore `closed` quand il se termine. Un appel lent qui se termine en `open` ou en `half-open` est ignoré pour l'état du circuit : il ne referme pas le circuit sans vraie sonde, et il ne prolonge pas l'ouverture. Son résultat est toujours renvoyé à l'appelant.
* Toutes les transitions passent par une méthode unique (`#transitionTo`), qui remet à zéro les compteurs propres à l'état d'arrivée.

Choix de conception : une erreur neutre ne rouvre pas le circuit, car un 404 ne prouve pas que le service distant est en panne. Avant ce choix, une sonde neutre gardait son créneau pour toujours et le circuit restait bloqué en `half-open` jusqu'au redémarrage du processus.

**Sonde qui ignore son signal :** le circuit reçoit le signal de l'appel (`execute(fn, { signal })`) et fait une course entre la callback et ce signal. Une sonde sourde se termine donc à l'échéance du timeout de tentative : `CustomTimeoutError` compte comme panne et libère le créneau. Son résultat tardif est ignoré. **Risque restant :** un appel direct à `CircuitBreaker.execute` sans signal reste coopératif, et une sonde qui ne se termine jamais y garde son créneau.
## Cache
Décider d'ajouter une politique de stale-while-revalidate. 

## Bulkhead
* Le délai d'un essai/d'une tentative par le Retry inclut l'attente du permis par le bulkhead. Le timeout de tentative couvre l'acquisition du permis. C'est la raison pour laquelle jepropage le signal combiné (tentative + global) au bulkhead.

## Journalisation
La bibliothèque ne dépend d'aucune solution de logging. L'utilisateur injecte son logger via `ResilienceClientConfig.logger` (interface `Logger` : `debug`, `info`, `warn`, `error` avec la signature `(message, meta)`, compatible winston et `console`). Sans logger injecté, un Null Object interne (`noopLogger`, non exporté) rend la bibliothèque silencieuse : une bibliothèque ne doit pas écrire sur la sortie standard sans qu'on le lui demande.

## Callback qui ignore son signal
Le timeout ne doit pas dépendre de la bonne volonté de la callback. Le Retry et le circuit breaker font une course (`raceWithSignal`, dans `signals.ts`) entre la callback et son signal : à l'échéance, ils rejettent avec `signal.reason`, quelle que soit l'erreur que la callback produira ensuite.

```
t=0                 timeout
│ Retry ── race ────┤ rejette avec CustomTimeoutError → backoff → tentative 2
│ Bulkhead permis ══╪════════════════╡ relâché à la vraie fin de fn
│ fn (sourde) ──────┼────────────────┘ résultat ignoré, rejet absorbé
```

Choix de conception : le bulkhead ne fait pas de course. Le permis reste pris jusqu'à la vraie fin de la callback, car le travail orphelin occupe toujours la ressource distante. La capacité baisse temporairement, mais le bulkhead ne laisse pas passer plus d'appels simultanés que configuré.

Effet de bord : une callback qui écoute le signal mais rejette avec sa propre erreur (`AbortError`, `CanceledError`…) est elle aussi requalifiée avec `signal.reason`. Un timeout de tentative est alors rejoué, quel que soit le client HTTP utilisé.

## Comment composer les patterns?
* **LogicalOperationResilientClient (circuit breaker autour du retry)**
Le circuit observe le résultat final de l'opération protégé. Le circuit ne compte pas les erreurs transitoires intermédiaires comme des échecs distincts.
Avantages:
* une erreur transitoire corrigé par le retry ne provoque pas nécessairement l'ouverture du circuit
* le circuit mesure la capacité du système à réussir une opération après application de sa politique de retry.
Inconvénients:
* la détection d'une panne persistante est plus lente car le circuit attend la fin des retries.
* un fournisseur qui échoue sur presque toutes les tentaives peut ne pas déclencher rapidement le disjoncteur si quelques tentatives finissent par réussir.

* **PerAttemptResilientClient (circuit braker à l'intérieur du retry)**
Le circuit breaker observe chaque tentative individuelle du retry.
Avantages:
* le circuit breaker peut détecter plus vite une panne persistante
Inconvénients:
* le circuit breaker peut s'ouvrir au milieu d'une séquence de retry

L'ordre de Resilience4j:
```text
Retry ( CircuitBreaker ( RateLimiter ( TimeLimiter ( Bulkhead ( Function ) ) ) ) )
```
https://resilience4j.readme.io/docs/getting-started-3#aspect-order