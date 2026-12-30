/* Quizly: World Geography — Offline-First Service Worker (Static Shell + Country Shapes + Recent Question Pool) */
const STATIC_CACHE = "quizly-static-v20";
const GEO_DATA_CACHE = "quizly-geo-data-v20";
const RECENT_POOL_CACHE = "quizly-geo-pool-v20";
const RECENT_POOL_PATH = "./__offline__/recent-geo-pool.json";

const STATIC_ASSETS = [
  "./",
  "./index.html",
  "./hero-globe.jpg",
  "./app-icon.png",
  "./favicon.svg",
  "./og-image.jpg",
  "./privacy-policy.html",
  "./account-deletion.html",
  "./geo-leaderboard.json",
  "./top-sharers.json",
  "./recent-winners.json"
];

const GEO_DATA_ASSETS = [
  "./geo-quiz-data.json"
];

const ACTIVE_CACHES = [STATIC_CACHE, GEO_DATA_CACHE, RECENT_POOL_CACHE];

function isSensitiveOrDynamicApi(url) {
  const host = url.hostname.toLowerCase();
  if (
    host.indexOf("googleapis.com") !== -1 ||
    host.indexOf("firebaseio.com") !== -1 ||
    host.indexOf("firebaseapp.com") !== -1 ||
    host.indexOf("gstatic.com") !== -1 ||
    host.indexOf("identitytoolkit") !== -1 ||
    host.indexOf("securetoken") !== -1
  ) {
    return true;
  }
  if (url.pathname.endsWith("/firebase-web-config.json")) {
    return true;
  }
  return false;
}

self.addEventListener("install", function (event) {
  event.waitUntil(
    Promise.all([
      caches.open(STATIC_CACHE).then(function (cache) {
        return Promise.all(
          STATIC_ASSETS.map(function (asset) {
            return cache.add(asset).catch(function () {});
          })
        );
      }),
      caches.open(GEO_DATA_CACHE).then(function (cache) {
        return Promise.all(
          GEO_DATA_ASSETS.map(function (asset) {
            return cache.add(asset).catch(function () {});
          })
        );
      })
    ]).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(
        keys.map(function (key) {
          if (ACTIVE_CACHES.indexOf(key) === -1) {
            return caches.delete(key);
          }
          return Promise.resolve();
        })
      );
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener("message", function (event) {
  var data = event && event.data;
  if (!data || typeof data !== "object") return;
  if (data.type === "CACHE_RECENT_GEO_POOL" && Array.isArray(data.items) && data.items.length > 0) {
    var payload = JSON.stringify({
      cachedAt: Date.now(),
      continent: typeof data.continent === "string" ? data.continent : "ALL",
      items: data.items.slice(0, 10)
    });
    event.waitUntil(
      caches.open(RECENT_POOL_CACHE).then(function (cache) {
        return cache.put(
          RECENT_POOL_PATH,
          new Response(payload, {
            status: 200,
            headers: { "Content-Type": "application/json; charset=utf-8" }
          })
        );
      })
    );
  }
});

self.addEventListener("fetch", function (event) {
  var req = event.request;
  if (!req || req.method !== "GET") return;

  var url;
  try {
    url = new URL(req.url);
  } catch (_err) {
    return;
  }

  // Only handle same-origin http/https requests; never cache Firebase/Auth endpoints
  if (url.origin !== self.location.origin || isSensitiveOrDynamicApi(url)) {
    return;
  }

  // Virtual endpoint serving the cached most-recent question pool for Airplane Mode
  if (url.pathname.endsWith("/__offline__/recent-geo-pool.json")) {
    event.respondWith(
      caches.open(RECENT_POOL_CACHE).then(function (cache) {
        return cache.match(RECENT_POOL_PATH).then(function (hit) {
          return hit || new Response(JSON.stringify({ items: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json; charset=utf-8" }
          });
        });
      })
    );
    return;
  }

  // Cache-first with background refresh for 2.5D silhouettes & geography data asset
  if (url.pathname.endsWith("/geo-quiz-data.json")) {
    event.respondWith(
      caches.open(GEO_DATA_CACHE).then(function (cache) {
        return cache.match(req).then(function (cached) {
          var networkFetch = fetch(req).then(function (resp) {
            if (resp && resp.ok) {
              cache.put(req, resp.clone());
            }
            return resp;
          }).catch(function () {
            return cached;
          });
          return cached || networkFetch;
        });
      })
    );
    return;
  }

  // Network-first with offline cache fallback for HTML documents & JSON leaderboard feeds
  var isNavigationOrFeed =
    req.mode === "navigate" ||
    url.pathname.endsWith("/") ||
    url.pathname.endsWith(".html") ||
    url.pathname.endsWith(".json");

  if (isNavigationOrFeed) {
    event.respondWith(
      fetch(req).then(function (resp) {
        if (resp && resp.ok) {
          var clone = resp.clone();
          caches.open(STATIC_CACHE).then(function (cache) {
            cache.put(req, clone);
          });
        }
        return resp;
      }).catch(function () {
        return caches.match(req).then(function (cached) {
          if (cached) return cached;
          if (req.mode === "navigate") {
            return caches.match("./index.html");
          }
          return new Response("{}", {
            status: 200,
            headers: { "Content-Type": "application/json; charset=utf-8" }
          });
        });
      })
    );
    return;
  }

  // Cache-first for static website media/icons (favicon.svg, og-image.jpg, etc.)
  event.respondWith(
    caches.match(req).then(function (cached) {
      if (cached) return cached;
      return fetch(req).then(function (resp) {
        if (resp && resp.ok) {
          var clone = resp.clone();
          caches.open(STATIC_CACHE).then(function (cache) {
            cache.put(req, clone);
          });
        }
        return resp;
      });
    })
  );
});
