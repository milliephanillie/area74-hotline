
import districts from "../districts.json";

/* =============================================
   CONFIGURATION
============================================= */

const TWILIO_NUMBER = "+18884577422";
const VOICE = "Polly.Joanna";
const MAX_LOCATION_ATTEMPTS = 3;
const DIAL_TIMEOUT = 30;

const GREETING =
    "Thank you for calling Alcoholics Anonymous Area 74, " +
    "serving Northern Wisconsin and the Upper Peninsula of Michigan. ";

const CITY_ALIASES = {
    "seymore": "seymour",
    "see more": "seymour",
    "depere": "de pere",
    "depeer": "de pere",
    "de peer": "de pere",
    "deep here": "de pere",
    "ash wab enon": "ashwaubenon",
    "ashwaubenon": "ashwaubenon",
    "su amico": "suamico",
    "suamico": "suamico",
    "osh kosh": "oshkosh",
    "nee nah": "neenah",
    "new london": "new london",
    "eau claire": "eau claire",
    "oh claire": "eau claire",
    "wisconsin rapid": "wisconsin rapids",
    "steven point": "stevens point",
    "stevens pointe": "stevens point",
    "sturgeon bay": "sturgeon bay",
    "manistique": "manistique",
    "menominee": "menominee",
    "marinette": "marinette",
    "menomonie": "menomonie",
    "laurium": "laurium",
    "l anse": "lanse",
    "landse": "lanse"
};

const DIGIT_WORDS = {
    zero: "0",
    oh: "0",
    one: "1",
    two: "2",
    three: "3",
    four: "4",
    five: "5",
    six: "6",
    seven: "7",
    eight: "8",
    nine: "9"
};

/* =============================================
   BUILD DISTRICT INDEXES

   All geographic data comes from districts.json.
============================================= */

const CITY_INDEX = new Map();
const ZIP_INDEX = new Map();
const CITY_HINTS = new Set();

function normalize(value) {
    return String(value || "")
        .toLowerCase()
        .replace(/['’]/g, "")
        .replace(/[^a-z0-9 ]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

function normalizeCity(value) {
    const city = normalize(value);
    return CITY_ALIASES[city] || city;
}

function normalizeState(value) {
    const state = normalize(value);

    if (state === "wi" || state === "wisconsin") {
        return "WI";
    }

    if (state === "mi" || state === "michigan") {
        return "MI";
    }

    return "";
}

function normalizeZip(value) {
    const match = String(value || "")
        .trim()
        .match(/^(\d{5})(?:-\d{4})?$/);

    return match ? match[1] : "";
}

function normalizeDistrict(value) {
    const id = String(value || "").trim();

    if (!/^\d{1,2}$/.test(id)) {
        return null;
    }

    const normalized = id.padStart(2, "0");

    return districts[normalized]
        ? normalized
        : null;
}

function addIndex(index, key, id, state) {
    if (!key) return;

    if (!index.has(key)) {
        index.set(key, []);
    }

    const entries = index.get(key);

    if (!entries.some(entry =>
        entry.id === id && entry.state === state
    )) {
        entries.push({ id, state });
    }
}

function indexLocation(id, location) {
    const state = normalizeState(location.state);

    if (!state) return;

    for (const city of location.cities || []) {
        CITY_HINTS.add(city);

        addIndex(
            CITY_INDEX,
            normalizeCity(city),
            id,
            state
        );
    }

    for (const [city, zipCodes] of Object.entries(
        location.cityZipCodes || {}
    )) {
        CITY_HINTS.add(city);

        addIndex(
            CITY_INDEX,
            normalizeCity(city),
            id,
            state
        );

        for (const zip of zipCodes || []) {
            addIndex(
                ZIP_INDEX,
                normalizeZip(zip),
                id,
                state
            );
        }
    }

    for (const zip of location.zipCodes || []) {
        const normalized = normalizeZip(zip);

        if (!normalized) continue;

        // Preserve geographic state for cross-state districts.
        const zipState =
            normalized.startsWith("49")
                ? "MI"
                : normalized.startsWith("5")
                    ? "WI"
                    : state;

        addIndex(
            ZIP_INDEX,
            normalized,
            id,
            zipState
        );
    }
}

for (const [id, district] of Object.entries(districts)) {
    indexLocation(id, district);

    for (const location of district.additionalLocations || []) {
        indexLocation(id, location);
    }
}

/* =============================================
   CLOUDFLARE WORKER
============================================= */

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        const path = url.pathname.replace(/\/+$/, "") || "/";

        if (request.method === "GET" && path === "/health") {
            return Response.json({
                status: "ok",
                service: "Area 74 AA Hotline",
                districts: Object.keys(districts).length,
                enabledDistricts: Object.values(districts)
                    .filter(district => district.enabled === true)
                    .length,
                indexedCities: CITY_INDEX.size,
                indexedZipCodes: ZIP_INDEX.size,
                fallbackConfigured: isValidDestination(
                    env.DEFAULT_FORWARD_NUMBER,
                    env
                ),
                signatureValidationConfigured:
                    Boolean(env.TWILIO_AUTH_TOKEN)
            }, {
                headers: {
                    "Cache-Control": "no-store"
                }
            });
        }

        if (request.method !== "POST") {
            return new Response("Method not allowed", {
                status: 405
            });
        }

        const allowedPaths = [
            "/",
            "/voice",
            "/confirm",
            "/location",
            "/location-retry",
            "/select-district",
            "/dial-status",
            "/fallback",
            "/fallback-status"
        ];

        if (!allowedPaths.includes(path)) {
            return new Response("Not found", {
                status: 404
            });
        }

        let params;

        /*
         * Validate the request before performing any
         * call routing or forwarding.
         */

        try {
            const contentType =
                request.headers.get("Content-Type") || "";

            if (!contentType.includes(
                "application/x-www-form-urlencoded"
            )) {
                return new Response(
                    "Unsupported content type",
                    { status: 415 }
                );
            }

            params = new URLSearchParams(
                await request.text()
            );

            const valid = await validateTwilio(
                request,
                params,
                env
            );

            if (!valid) {
                return new Response("Forbidden", {
                    status: 403
                });
            }
        } catch {
            return new Response("Forbidden", {
                status: 403
            });
        }

        try {
            const attempt = parseAttempt(
                url.searchParams.get("attempt")
            );

            switch (path) {
                case "/":
                case "/voice":
                    return handleIncomingCall(params, env);

                case "/confirm":
                    return handleConfirmation(
                        url.searchParams.get("district"),
                        params,
                        env,
                        attempt
                    );

                case "/location":
                case "/location-retry":
                    return handleLocation(
                        params,
                        env,
                        attempt
                    );

                case "/select-district":
                    return handleDistrictSelection(
                        url.searchParams.get("ids"),
                        params,
                        env,
                        attempt
                    );

                case "/dial-status":
                    return handleDialStatus(
                        params,
                        env,
                        url.searchParams.get("district")
                    );

                case "/fallback":
                    return handleFallback(env);

                case "/fallback-status":
                    return handleFallbackStatus(params);

                default:
                    return new Response("Not found", {
                        status: 404
                    });
            }
        } catch (error) {
            // Never log phone numbers or full caller payloads.
            console.error(
                "Area 74 routing error:",
                error.name
            );

            if (
                path === "/fallback" ||
                path === "/fallback-status"
            ) {
                return unavailableResponse();
            }

            return handleFallback(env);
        }
    }
};

/* =============================================
   INCOMING CALL
============================================= */

function handleIncomingCall(params, env) {
    const country = String(
        params.get("FromCountry") ||
        params.get("CallerCountry") ||
        ""
    ).toUpperCase();

    const city =
        params.get("FromCity") ||
        params.get("CallerCity") ||
        "";

    const state =
        params.get("FromState") ||
        params.get("CallerState") ||
        "";

    const zip =
        params.get("FromZip") ||
        params.get("CallerZip") ||
        "";

    /*
     * Twilio geography describes the phone number.
     * It does not establish the caller's actual location.
     */

    if (country && country !== "US") {
        return locationMenu(GREETING);
    }

    const matches = findDistricts({
        city,
        state,
        zip
    });

    if (matches.length === 1) {
        return confirmationMenu(
            matches[0],
            GREETING,
            0
        );
    }

    /*
     * Do not automatically choose between multiple
     * geographic matches or conflicting metadata.
     */

    return locationMenu(GREETING);
}

/* =============================================
   DISTRICT LOOKUP
============================================= */

function getIndexedDistricts(index, key, state = "") {
    const entries = index.get(key) || [];

    const matches = entries.filter(entry =>
        !state || entry.state === state
    );

    return [...new Set(
        matches.map(entry => entry.id)
    )].sort();
}

function findByCity(city, state = "") {
    return getIndexedDistricts(
        CITY_INDEX,
        normalizeCity(city),
        normalizeState(state)
    );
}

function findByZip(zip, state = "") {
    const normalized = normalizeZip(zip);

    if (!normalized) {
        return [];
    }

    return getIndexedDistricts(
        ZIP_INDEX,
        normalized,
        normalizeState(state)
    );
}

function findDistricts({
    city = "",
    state = "",
    zip = ""
} = {}) {
    const normalizedState = normalizeState(state);

    if (state && !normalizedState) {
        return [];
    }

    const cityMatches = city
        ? findByCity(city, normalizedState)
        : [];

    const zipMatches = zip
        ? findByZip(zip, normalizedState)
        : [];

    /*
     * When both city and ZIP match, require them
     * to agree before suggesting a district.
     */

    if (cityMatches.length && zipMatches.length) {
        return cityMatches.filter(id =>
            zipMatches.includes(id)
        );
    }

    if (cityMatches.length) {
        return cityMatches;
    }

    if (zipMatches.length) {
        return zipMatches;
    }

    return [];
}

/* =============================================
   LOCATION CONFIRMATION
============================================= */

function confirmationMenu(
    id,
    prefix = "",
    attempt = 0
) {
    const district = districts[id];

    if (!district) {
        return locationMenu(prefix, attempt);
    }

    const action =
        `/confirm?district=${id}&attempt=${attempt}`;

    return twiml(`
        <Gather
            input="dtmf speech"
            numDigits="1"
            language="en-US"
            speechTimeout="auto"
            timeout="6"
            actionOnEmptyResult="true"
            action="${escapeXml(action)}"
            method="POST"
        >
            ${say(
                prefix +
                "Are you seeking assistance in the " +
                district.name +
                " area? " +
                "If yes, press 1 or say yes. " +
                "For another location, press 2 or say no. " +
                "For general assistance, press zero."
            )}
        </Gather>
    `);
}

function handleConfirmation(
    id,
    params,
    env,
    attempt = 0
) {
    const district = normalizeDistrict(id);

    const digits = params.get("Digits") || "";

    const speech = normalize(
        params.get("SpeechResult")
    );

    if (
        digits === "0" ||
        wantsGeneralAssistance(speech)
    ) {
        return handleFallback(env);
    }

    if (
        district &&
        (
            digits === "1" ||
            [
                "yes",
                "correct",
                "yeah",
                "yep",
                "one",
                "1",
                "that is correct",
                "thats correct"
            ].includes(speech)
        )
    ) {
        return routeToDistrict(district, env);
    }

    if (
        digits === "2" ||
        ["no", "nope", "two", "2"].includes(speech)
    ) {
        return locationMenu("", attempt + 1, env);
    }

    if (attempt + 1 >= MAX_LOCATION_ATTEMPTS) {
        return handleFallback(env);
    }

    return locationMenu(
        "Let us find the appropriate district. ",
        attempt + 1,
        env
    );
}

/* =============================================
   MANUAL LOCATION MENU
============================================= */

function parseAttempt(value) {
    const attempt = Number.parseInt(value || "0", 10);

    return Number.isFinite(attempt)
        ? Math.max(
            0,
            Math.min(attempt, MAX_LOCATION_ATTEMPTS)
        )
        : 0;
}

function locationMenu(
    prefix = "",
    attempt = 0,
    env = {}
) {
    if (attempt >= MAX_LOCATION_ATTEMPTS) {
        return handleFallback(env);
    }

    const action = `/location?attempt=${attempt}`;

    /*
     * Speech hints improve recognition of unusual
     * Wisconsin and Michigan city names.
     */

    const hints = [
        ...CITY_HINTS,
        "Wisconsin",
        "Michigan",
        "ZIP code",
        "district",
        "general assistance",
        "volunteer",
        "operator"
    ].slice(0, 400).join(",");

    return twiml(`
        <Gather
            input="dtmf speech"
            language="en-US"
            speechTimeout="auto"
            timeout="8"
            finishOnKey="#"
            hints="${escapeXml(hints)}"
            actionOnEmptyResult="true"
            action="${escapeXml(action)}"
            method="POST"
        >
            ${say(
                prefix +
                "Please say the name of the city where " +
                "you are seeking assistance. " +
                "You may also enter your five digit ZIP code, " +
                "followed by the pound key. " +
                "If you know your two digit A A district number, " +
                "you may enter that followed by the pound key. " +
                "For general assistance, press zero " +
                "followed by the pound key."
            )}
        </Gather>
    `);
}

function handleLocation(
    params,
    env,
    attempt = 0
) {
    const digits = String(
        params.get("Digits") || ""
    ).trim();

    const speech = String(
        params.get("SpeechResult") || ""
    ).trim();

    if (
        digits === "0" ||
        digits === "00" ||
        wantsGeneralAssistance(normalize(speech))
    ) {
        return handleFallback(env);
    }

    let matches = [];

    /*
     * Explicitly entered district number.
     */

    if (/^\d{1,2}$/.test(digits)) {
        const id = normalizeDistrict(digits);

        if (id) {
            return routeToDistrict(id, env);
        }
    }

    /*
     * ZIP code entered using the telephone keypad.
     */

    if (/^\d{5}$/.test(digits)) {
        matches = findByZip(digits);
    }

    /*
     * Spoken city, ZIP code or district number.
     */

    if (!digits && speech) {
        const result = parseSpeech(speech);

        if (result.type === "district") {
            const id = normalizeDistrict(result.value);

            if (id) {
                return routeToDistrict(id, env);
            }
        }

        if (result.type === "zip") {
            matches = findByZip(result.value);
        }

        if (result.type === "city") {
            matches = findDistricts({
                city: result.city,
                state: result.state
            });
        }
    }

    if (matches.length === 1) {
        return confirmationMenu(
            matches[0],
            "",
            attempt
        );
    }

    if (matches.length > 1) {
        return districtSelectionMenu(
            matches,
            attempt
        );
    }

    if (attempt + 1 >= MAX_LOCATION_ATTEMPTS) {
        return handleFallback(env);
    }

    return locationMenu(
        "We were unable to identify that location. " +
        "Please try again. ",
        attempt + 1,
        env
    );
}

/* =============================================
   SPEECH RECOGNITION
============================================= */

function wantsGeneralAssistance(text) {
    return [
        "zero",
        "0",
        "operator",
        "volunteer",
        "general",
        "general assistance",
        "help",
        "representative",
        "speak to a volunteer",
        "talk to someone"
    ].includes(text);
}

function spokenDigits(value) {
    const words = normalize(value).split(" ");

    let digits = "";

    for (const word of words) {
        if (/^\d+$/.test(word)) {
            digits += word;
        } else if (
            Object.prototype.hasOwnProperty.call(
                DIGIT_WORDS,
                word
            )
        ) {
            digits += DIGIT_WORDS[word];
        } else {
            return "";
        }
    }

    return digits;
}

function parseSpeech(speech) {
    let text = normalize(speech);

    const numberText = text
        .replace(/^my zip code is\s+/, "")
        .replace(/^zip code\s+/, "")
        .replace(/^zip\s+/, "")
        .trim();

    const numeric = spokenDigits(numberText);

    if (/^\d{5}$/.test(numeric)) {
        return {
            type: "zip",
            value: numeric
        };
    }

    /*
     * Spoken district examples:
     * "District one"
     * "District zero two"
     * "District 22"
     */

    if (/^district\s+/.test(text)) {
        const value = text
            .replace(/^district\s+/, "")
            .trim();

        const districtNumber =
            spokenDigits(value) || value;

        return {
            type: "district",
            value: districtNumber
        };
    }

    /*
     * Remove common conversational prefixes.
     */

    text = text
        .replace(/^(i am|im) (located )?in\s+/, "")
        .replace(/^i live in\s+/, "")
        .replace(/^i need help in\s+/, "")
        .replace(/^i am calling from\s+/, "")
        .replace(/^calling from\s+/, "")
        .replace(/^the city of\s+/, "")
        .replace(/^near\s+/, "")
        .replace(/\s+please$/, "")
        .trim();

    const stateMatch = text.match(
        /\b(wisconsin|michigan|wi|mi)$/
    );

    const state = stateMatch
        ? normalizeState(stateMatch[0])
        : "";

    const city = stateMatch
        ? text.slice(0, stateMatch.index).trim()
        : text;

    return {
        type: "city",
        city: normalizeCity(city),
        state
    };
}

/* =============================================
   AMBIGUOUS DISTRICT SELECTION
============================================= */

function districtSelectionMenu(
    ids,
    attempt = 0
) {
    const validIds = [...new Set(ids)]
        .filter(id => districts[id])
        .slice(0, 8);

    const options = validIds.map(
        (id, index) =>
            "For " +
            districts[id].name +
            ", press " +
            (index + 1) +
            ". "
    ).join("");

    const action =
        `/select-district?ids=${validIds.join(",")}` +
        `&attempt=${attempt}`;

    return twiml(`
        <Gather
            input="dtmf"
            numDigits="1"
            timeout="8"
            actionOnEmptyResult="true"
            action="${escapeXml(action)}"
            method="POST"
        >
            ${say(
                "That location matches more than one district. " +
                options +
                "To enter another location, press 9. " +
                "For general assistance, press zero."
            )}
        </Gather>
    `);
}

function handleDistrictSelection(
    rawIds,
    params,
    env,
    attempt = 0
) {
    const ids = String(rawIds || "")
        .split(",")
        .filter(id => districts[id])
        .slice(0, 8);

    const digits = params.get("Digits") || "";

    if (digits === "0") {
        return handleFallback(env);
    }

    if (digits === "9") {
        return locationMenu(
            "",
            attempt + 1,
            env
        );
    }

    const index = Number(digits) - 1;

    if (
        digits &&
        Number.isInteger(index) &&
        ids[index]
    ) {
        return routeToDistrict(ids[index], env);
    }

    if (attempt + 1 >= MAX_LOCATION_ATTEMPTS) {
        return handleFallback(env);
    }

    return locationMenu(
        "Please provide your location again. ",
        attempt + 1,
        env
    );
}

/* =============================================
   DISTRICT CALL FORWARDING
============================================= */

function getTwilioNumber(env) {
    return String(
        env.TWILIO_NUMBER || TWILIO_NUMBER
    ).trim();
}

function isValidDestination(phone, env = {}) {
    const number = String(phone || "").trim();

    return (
        /^\+1[2-9]\d{2}[2-9]\d{6}$/.test(number) &&
        number !== getTwilioNumber(env) &&
        number !== TWILIO_NUMBER
    );
}

function routeToDistrict(id, env) {
    const district = districts[id];

    if (!district) {
        return handleFallback(env);
    }

    /*
     * Never automatically activate a district.
     * The enabled setting in districts.json controls
     * whether its phone number can receive calls.
     */

    if (
        district.enabled !== true ||
        !isValidDestination(district.phone, env)
    ) {
        return handleFallback(
            env,
            "Direct forwarding to " +
            district.name +
            " is not currently available. "
        );
    }

    const action = `/dial-status?district=${id}`;

    return dialResponse({
        phone: district.phone,
        action,
        env,
        message:
            "Please hold while we connect you " +
            "with Alcoholics Anonymous in " +
            district.name +
            "."
    });
}

function dialResponse({
    phone,
    action,
    message,
    env
}) {
    return twiml(`
        ${say(message)}

        <Dial
            callerId="${escapeXml(getTwilioNumber(env))}"
            answerOnBridge="true"
            timeout="${DIAL_TIMEOUT}"
            record="do-not-record"
            action="${escapeXml(action)}"
            method="POST"
        >
            <Number>${escapeXml(phone)}</Number>
        </Dial>
    `);
}

/* =============================================
   CALL STATUS AND FAILOVER
============================================= */

function handleDialStatus(
    params,
    env,
    id = ""
) {
    const status = String(
        params.get("DialCallStatus") || ""
    ).toLowerCase();

    if (
        status === "completed" ||
        status === "answered" ||
        status === "canceled"
    ) {
        return twiml("<Hangup/>");
    }

    /*
     * Avoid dialing the same destination twice
     * if the district number is also the fallback.
     */

    const districtPhone = districts[id]?.phone;
    const fallback = env.DEFAULT_FORWARD_NUMBER;

    if (
        districtPhone &&
        fallback &&
        districtPhone === fallback
    ) {
        return unavailableResponse();
    }

    return handleFallback(
        env,
        "We were unable to connect your call " +
        "to the local district. "
    );
}

function handleFallback(env, prefix = "") {
    const fallback = String(
        env.DEFAULT_FORWARD_NUMBER || ""
    ).trim();

    if (!isValidDestination(fallback, env)) {
        return unavailableResponse();
    }

    return dialResponse({
        phone: fallback,
        action: "/fallback-status",
        env,
        message:
            prefix +
            "Please hold while we connect you " +
            "with our general Alcoholics Anonymous " +
            "answering service."
    });
}

function handleFallbackStatus(params) {
    const status = String(
        params.get("DialCallStatus") || ""
    ).toLowerCase();

    if (
        status === "completed" ||
        status === "answered" ||
        status === "canceled"
    ) {
        return twiml("<Hangup/>");
    }

    return unavailableResponse();
}

function unavailableResponse() {
    return twiml(`
        ${say(
            "We are sorry that a volunteer is not " +
            "available right now. " +
            "Please visit A A dot org to find " +
            "Alcoholics Anonymous meetings and " +
            "contact information near you. " +
            "You may also visit Area seventy four dot org. " +
            "If you are experiencing a medical emergency, " +
            "please call nine one one."
        )}

        <Hangup/>
    `);
}

/* =============================================
   TWILIO WEBHOOK SIGNATURE VALIDATION
============================================= */

async function validateTwilio(
    request,
    params,
    env
) {
    const signature = request.headers.get(
        "X-Twilio-Signature"
    );

    const authToken = env.TWILIO_AUTH_TOKEN;

    if (!signature || !authToken) {
        return false;
    }

    /*
     * Optional configured public origin for deployments
     * behind a proxy or custom hostname.
     */

    let requestUrl = request.url;

    if (env.PUBLIC_BASE_URL) {
        const incoming = new URL(request.url);
        const publicBase = new URL(env.PUBLIC_BASE_URL);

        requestUrl =
            publicBase.origin +
            incoming.pathname +
            incoming.search;
    }

    let payload = requestUrl;

    const keys = [...new Set(
        params.keys()
    )].sort();

    for (const key of keys) {
        const values = [...new Set(
            params.getAll(key)
        )].sort();

        for (const value of values) {
            payload += key + value;
        }
    }

    try {
        const encoder = new TextEncoder();

        const cryptoKey = await crypto.subtle.importKey(
            "raw",
            encoder.encode(authToken),
            {
                name: "HMAC",
                hash: "SHA-1"
            },
            false,
            ["verify"]
        );

        const signatureBytes = Uint8Array.from(
            atob(signature),
            character => character.charCodeAt(0)
        );

        return await crypto.subtle.verify(
            "HMAC",
            cryptoKey,
            signatureBytes,
            encoder.encode(payload)
        );
    } catch {
        return false;
    }
}

/* =============================================
   TWIML UTILITIES
============================================= */

function say(message) {
    return `
        <Say voice="${VOICE}" language="en-US">
            ${escapeXml(message)}
        </Say>
    `;
}

function twiml(body) {
    return new Response(
        '<?xml version="1.0" encoding="UTF-8"?>' +
        `<Response>${body}</Response>`,
        {
            status: 200,
            headers: {
                "Content-Type": "text/xml; charset=UTF-8",
                "Cache-Control": "no-store"
            }
        }
    );
}

function escapeXml(value) {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");
}
