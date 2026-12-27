/*
 * Performance-path regression tests for dribbblish-dynamic.js.
 * Ported from spicetify-dynamic-theme's perf suite, adapted to this
 * file's structure (no Kawarp canvas, no album GraphQL year line --
 * those cases do not exist here):
 *
 * 1. Applying an unchanged palette / mode writes ZERO CSS vars.
 * 2. Applying a palette twice inside a frame dedupes equal var writes.
 * 3. isLight / setLightness behave, with no implicit-global leak.
 * 4. One cover decode is cached and reused (no re-encode, no re-download).
 * 5. Release check is cached for 12h in localStorage; version compare
 *    is numeric, not lexicographic.
 *
 * Run with: node tests/perf-paths.test.js
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const SOURCE = path.join(__dirname, "..", "dribbblish-dynamic.js");
let source = fs.readFileSync(SOURCE, "utf8");
const HOOK_ANCHOR = 'Spicetify.Player.addEventListener("songchange", songchange);';
if (!source.includes(HOOK_ANCHOR)) throw new Error("test harness: hook anchor missing");
source = source.replace(
    HOOK_ANCHOR,
    `window.__hooks = {
        songchange,
        updateColors,
        queueThemeVar,
        coverToDataURL,
        isLight,
        setLightness,
        isNewerVersion,
        textColor: () => textColor
    };
    ${HOOK_ANCHOR}`
);

function makeEl() {
    return {
        id: "",
        innerHTML: "",
        textContent: "",
        width: 0,
        height: 0,
        style: {
            props: Object.create(null),
            writes: 0,
            setProperty(k, v) {
                this.writes++;
                this.props[k] = String(v);
            },
            getPropertyValue(k) {
                return Object.prototype.hasOwnProperty.call(this.props, k) ? this.props[k] : "";
            },
            removeProperty() {}
        },
        dataset: {},
        classList: { add() {}, remove() {}, contains: () => false },
        setAttribute() {},
        getAttribute: () => null,
        append() {},
        appendChild() {},
        insertBefore() {},
        addEventListener() {},
        closest: () => null,
        querySelectorAll: () => [],
        querySelector: () => null,
        click() {},
        get firstChild() {
            return null;
        },
        get children() {
            return [];
        },
        get parentElement() {
            return null;
        }
    };
}

function buildContext(opts = {}) {
    const rafQueue = [];
    let rafSeq = 0;
    const canceled = new Set();
    const timers = [];
    const images = [];
    const counters = { drawImage: 0, toDataURL: 0 };
    const root = makeEl();
    const state = {};
    const fetchCalls = [];
    const storage = opts.storage || new Map();

    const canvas = makeEl();
    canvas.id = "dynamic-bg-canvas";

    const docListeners = {};
    const document = {
        documentElement: root,
        body: makeEl(),
        hidden: false,
        getElementById(id) {
            return id === "dynamic-bg-canvas" ? canvas : null;
        },
        querySelector: () => null,
        querySelectorAll: () => [],
        createElement(tag) {
            const el = makeEl();
            if (tag === "canvas") {
                el.getContext = () => ({
                    drawImage() {
                        counters.drawImage++;
                    }
                });
                el.toDataURL = () => {
                    counters.toDataURL++;
                    return "data:image/jpeg;base64,MOCKTHUMB";
                };
            }
            return el;
        },
        addEventListener(ev, fn) {
            (docListeners[ev] = docListeners[ev] || []).push(fn);
        }
    };

    const computed = {
        "--spice-main": opts.light ? "#FFFFFF" : "#0A0A0A",
        "--spice-dark": opts.light ? "#000000" : "#010101",
        "--is_light": opts.light ? "1" : "0",
        "--image_url": ""
    };
    const getComputedStyle = () => ({
        getPropertyValue(name) {
            return computed[name] !== undefined ? computed[name] : "";
        }
    });

    const requestAnimationFrame = (cb) => {
        rafQueue.push({ id: ++rafSeq, cb });
        return rafSeq;
    };
    const cancelAnimationFrame = (id) => {
        canceled.add(id);
    };

    const window = {
        innerWidth: 1280,
        innerHeight: 720,
        devicePixelRatio: 1,
        requestAnimationFrame,
        cancelAnimationFrame,
        matchMedia: () => ({ matches: false, addEventListener() {} }),
        addEventListener() {}
    };

    class ImageMock {
        constructor() {
            this.crossOrigin = null;
            this.src = "";
            this.naturalWidth = 300;
            this.naturalHeight = 300;
            this.complete = true;
            images.push(this);
        }
    }

    const localStorage = {
        getItem: (k) => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => storage.set(k, String(v)),
        removeItem: (k) => storage.delete(k)
    };

    const Spicetify = {
        Platform: {
            PlayerAPI: { _state: state },
            AuthorizationAPI: { getState: () => ({ token: { accessToken: "x" } }) },
            version: "1.3.9",
            PlatformData: { client_version_triple: "1.3.9", app_platform: "web", os_name: "windows" }
        },
        Player: { data: state, addEventListener() {} },
        Config: {},
        showNotification() {},
        Tippy: () => ({ setProps() {} }),
        TippyProps: {},
        GraphQL: undefined,
        colorExtractor: async () => ({ VIBRANT: "#3B5BDB" })
    };

    const fetch = (url) => {
        fetchCalls.push(String(url));
        if (String(url).includes("api.github.com/repos/JulienMaille/dribbblish-dynamic-theme/releases/latest")) {
            return Promise.resolve({ json: async () => ({ tag_name: "1.4.1", name: "1.4.1 Spotify 1.3.13 fixes" }) });
        }
        return Promise.resolve({ json: async () => ({}) });
    };

    const sandbox = {
        window,
        document,
        getComputedStyle,
        Spicetify,
        Vibrant: undefined,
        Image: ImageMock,
        fetch,
        localStorage,
        requestAnimationFrame,
        cancelAnimationFrame,
        setTimeout: (fn, ms) => {
            timers.push({ fn, ms });
            return timers.length;
        },
        clearTimeout: () => {},
        performance: { now: () => 0 },
        console: { log: console.log, error: console.error, warn: () => {} },
        matchMedia: window.matchMedia,
        Event: class {},
        encodeURI,
        Date,
        Math,
        Map,
        JSON,
        Number,
        String,
        Object,
        Array,
        isNaN,
        parseInt,
        Promise
    };
    sandbox.globalThis = sandbox;
    sandbox.window = window;
    const context = vm.createContext(sandbox);
    vm.runInContext(source, context, { filename: "dribbblish-dynamic.js" });

    function flushRaf(now = 1000) {
        const q = rafQueue.splice(0, rafQueue.length);
        for (const { id, cb } of q) if (!canceled.has(id)) cb(now);
    }

    return {
        context,
        window,
        document,
        root,
        state,
        canvas,
        images,
        counters,
        fetchCalls,
        storage,
        rafQueue,
        hooks: window.__hooks,
        flushRaf
    };
}

function assert(cond, msg) {
    if (!cond) {
        console.error("FAIL: " + msg);
        process.exitCode = 1;
        return false;
    }
    console.log("PASS: " + msg);
    return true;
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

(async () => {
    // --- unit: isLight / setLightness (no implicit-global leak)--------------
    {
        const h = buildContext();
        assert(h.hooks.isLight("#ffffff") === true, "isLight(white) is true");
        assert(h.hooks.isLight("#000000") === false, "isLight(black) is false");
        assert(h.hooks.isLight("#808080") === false, "isLight(mid grey 128) is false (not > 128)");
        assert(h.hooks.isLight("#3B5BDB") === false, "isLight(vibrant blue) is false");
        const out = h.hooks.setLightness("#3B5BDB", 0.45);
        assert(/^#[0-9a-f]{6}$/i.test(out), `setLightness returns a hex colour (${out})`);
        assert(h.context.hsl === undefined, "setLightness does not leak an implicit global hsl");
    }

    // --- version compare: numeric, not lexicographic ------------------------
    {
        const h = buildContext();
        assert(h.hooks.isNewerVersion("1.4.1", "1.4.0") === true, "1.4.1 > 1.4.0");
        assert(h.hooks.isNewerVersion("1.4.1", "1.4.1") === false, "1.4.1 !> 1.4.1");
        assert(h.hooks.isNewerVersion("1.10.0", "1.9.9") === true, "1.10.0 > 1.9.9 (string compare would fail)");
        assert(h.hooks.isNewerVersion("v1.5", "1.4.9") === true, "v1.5 > 1.4.9");
        assert(h.hooks.isNewerVersion("1.4", "1.4.1") === false, "1.4 !> 1.4.1");
    }

    // --- palette / var write dedupe ------------------------------------------
    {
        const h = buildContext();
        h.flushRaf(); // settle the initial flush
        const rootStyle = h.root.style;
        rootStyle.writes = 0;
        h.hooks.updateColors("#3B5BDB");
        h.flushRaf();
        const first = rootStyle.writes;
        assert(first > 0, `first palette application writes theme vars (${first})`);
        rootStyle.writes = 0;
        h.hooks.updateColors("#3B5BDB");
        h.flushRaf();
        assert(rootStyle.writes === 0, "identical palette + mode writes 0 CSS vars");
        rootStyle.writes = 0;
        h.hooks.updateColors("#E63946");
        h.flushRaf();
        assert(rootStyle.writes > 0, "different palette writes vars again");

        rootStyle.writes = 0;
        h.hooks.queueThemeVar("--spice-test-dedupe", "#abcdef");
        h.flushRaf();
        assert(rootStyle.writes === 1 && rootStyle.props["--spice-test-dedupe"] === "#abcdef", "new queued var is written");
        rootStyle.writes = 0;
        h.hooks.queueThemeVar("--spice-test-dedupe", "#abcdef");
        h.flushRaf();
        assert(rootStyle.writes === 0, "queued var with identical value is skipped");
    }

    // --- cover decode cache ---------------------------------------------------
    {
        const h = buildContext();
        h.flushRaf();
        h.state.item = {
            uri: "spotify:track:1",
            metadata: { image_large_url: "https://i.scdn.co/image/abc" }
        };
        h.hooks.coverToDataURL("https://i.scdn.co/image/abc", "spotify:track:1");
        assert(h.images.length === 1, "fresh cover loads one image");
        h.images[0].onload();
        assert(h.root.style.props["--image_url"] === 'url("data:image/jpeg;base64,MOCKTHUMB")', "CSS --image_url is the inlined thumb");
        const dataUrlCalls = h.counters.toDataURL;
        h.hooks.coverToDataURL("https://i.scdn.co/image/abc", "spotify:track:1");
        assert(h.images.length === 1, "cached cover reuses the cached thumb (no new Image)");
        assert(h.counters.toDataURL === dataUrlCalls, "cached cover is not re-encoded");
    }

    // --- release check cache (12h) ---------------------------------------------
    {
        const storage = new Map();
        const h1 = buildContext({ storage });
        await tick();
        await tick();
        const cached = storage.get("dribbblish-dynamic:release-check");
        assert(!!cached && JSON.parse(cached).tag === "1.4.1", "release check caches the latest tag in localStorage");
        const gh1 = h1.fetchCalls.filter((u) => u.includes("api.github.com")).length;
        assert(gh1 === 1, `first startup fetches the latest release once (${gh1})`);

        const h2 = buildContext({ storage });
        await tick();
        await tick();
        const gh2 = h2.fetchCalls.filter((u) => u.includes("api.github.com")).length;
        assert(gh2 === 0, "second startup within TTL reuses the cache (no fetch)");
    }

    if (process.exitCode) {
        console.error("\nPerf-path tests FAILED");
    } else {
        console.log("\nPerf-path tests PASSED");
    }
})();
