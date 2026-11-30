import districts from "./districts.json";

const TWILIO_NUMBER = "+18884577422";

const VOICE = "Polly.Joanna";

const GREETING =
  "Thank you for calling Alcoholics Anonymous Area 74, " +
  "serving Northern Wisconsin and the Upper Peninsula of Michigan. ";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    try {
      if (
        request.method === "GET" &&
        url.pathname === "/health"
      ) {
        return Response.json({
          status: "ok",
          service: "Area 74 AA Hotline"
        });
      }

      if (request.method !== "POST") {
        return new Response("Method not allowed", {
          status: 405
        });
      }

      const params = new URLSearchParams(
        await request.text()
      );

      if (!(await validateTwilio(request, params, env))) {
        return new Response("Forbidden", {
          status: 403
        });
      }

      const path = url.pathname;
      const digits = params.get("Digits") || "";

      switch (path) {
        case "/":
        case "/voice":
          return handleIncomingCall(params, env);

        case "/confirm":
          return handleConfirmation(
            url.searchParams.get("district"),
            digits,
            env
          );

        case "/location":
          return handleLocation(params, env);

        case "/location-retry":
          return handleLocation(params, env, true);

        case "/dial-status":
          return handleDialStatus(params, env);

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
      console.error(
        "Area 74 hotline processing error:",
        error.name
      );

      return handleFallback(env);
    }
  }
};


/* =============================================
   INCOMING CALL
============================================= */

function handleIncomingCall(params, env) {
  const city = params.get("FromCity") || "";
  const state = params.get("FromState") || "";
  const zip = params.get("FromZip") || "";
  const country = params.get("FromCountry") || "";

  let district = null;

  if (!country || country === "US") {
    district = findDistrict(city, state, zip, env);
  }

  if (!district) {
    return locationMenu(GREETING);
  }

  const config = districts[district];

  return twiml(`
    <Gather
      input="dtmf"
      numDigits="1"
      timeout="6"
      actionOnEmptyResult="true"
      action="/confirm?district=${district}"
      method="POST"
    >
      ${say(
        GREETING +
        "If you are calling for assistance in " +
        config.name +
        ", press 1. " +
        "For another location, press 2. " +
        "For general assistance, press 0."
      )}
    </Gather>
  `);
}


/* =============================================
   DISTRICT LOOKUP
============================================= */

function normalize(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeState(state) {
  const value = normalize(state);

  if (value === "wisconsin" || value === "wi") {
    return "WI";
  }

  if (value === "michigan" || value === "mi") {
    return "MI";
  }

  return "";
}

function findDistrict(city, state, zip, env) {
  const normalizedCity = normalize(city);
  const normalizedState = normalizeState(state);

  if (state && !normalizedState) {
    return null;
  }

  if (normalizedCity) {
    const matches = new Set();

    for (const [id, district] of Object.entries(districts)) {
      const locations = [
        {
          state: district.state,
          cities: district.cities
        },
        ...(district.additionalLocations || [])
      ];

      for (const location of locations) {
        if (
          normalizedState &&
          location.state !== normalizedState
        ) {
          continue;
        }

        if (
          location.cities.some(
            item => normalize(item) === normalizedCity
          )
        ) {
          matches.add(id);
        }
      }
    }

    if (matches.size === 1) {
      return [...matches][0];
    }

    if (matches.size > 1) {
      return null;
    }
  }

  const zipDistrict = findByZip(zip, env);

  if (
    zipDistrict &&
    normalizedState &&
    districts[zipDistrict].state !== normalizedState &&
    !(districts[zipDistrict].additionalLocations || [])
      .some(location => location.state === normalizedState)
  ) {
    return null;
  }

  return zipDistrict;
}

function findByZip(zip, env) {
  if (!/^\d{5}$/.test(zip)) {
    return null;
  }

  try {
    const map = JSON.parse(
      env.ZIP_DISTRICT_MAP || "{}"
    );

    const id = String(map[zip] || "")
      .padStart(2, "0");

    return districts[id] ? id : null;

  } catch {
    return null;
  }
}


/* =============================================
   LOCATION CONFIRMATION
============================================= */

function handleConfirmation(district, digits, env) {
  if (digits === "1" && districts[district]) {
    return routeToDistrict(district, env);
  }

  if (digits === "0") {
    return handleFallback(env);
  }

  return locationMenu();
}


/* =============================================
   MANUAL LOCATION MENU
============================================= */

function locationMenu(prefix = "", retry = false) {
  const action = retry
    ? "/location-retry"
    : "/location";

  return twiml(`
    <Gather
      input="speech dtmf"
      language="en-US"
      speechTimeout="auto"
      timeout="7"
      finishOnKey="#"
      actionOnEmptyResult="true"
      action="${action}"
      method="POST"
    >
      ${say(
        prefix +
        "Please say the city and state where " +
        "you are seeking assistance. " +
        "For example, Green Bay, Wisconsin. " +
        "You may also enter your five digit ZIP code " +
        "or your two digit A A district number, " +
        "followed by the pound key. " +
        "For general assistance, press zero, " +
        "followed by the pound key."
      )}
    </Gather>
  `);
}

function handleLocation(params, env, retry = false) {
  const digits = params.get("Digits") || "";
  const speech = params.get("SpeechResult") || "";

  if (digits === "0" || digits === "00") {
    return handleFallback(env);
  }

  let district = null;

  if (/^\d{2}$/.test(digits)) {
    district = districts[digits]
      ? digits
      : null;
  }

  if (/^\d{5}$/.test(digits)) {
    district = findByZip(digits, env);
  }

  if (!district && speech) {
    district = findBySpeech(speech);
  }

  if (district) {
    return routeToDistrict(district, env);
  }

  if (retry) {
    return handleFallback(env);
  }

  return locationMenu(
    "We were unable to identify your location. ",
    true
  );
}


/* =============================================
   SPEECH RECOGNITION
============================================= */

function findBySpeech(speech) {
  const text = normalize(speech);

  const stateMatch = text.match(
    /\b(wisconsin|michigan|wi|mi)$/
  );

  const state = stateMatch
    ? normalizeState(stateMatch[0])
    : "";

  const city = stateMatch
    ? text.slice(0, stateMatch.index).trim()
    : text;

  return findDistrict(city, state, "", {});
}


/* =============================================
   DISTRICT FORWARDING
============================================= */

function routeToDistrict(id, env) {
  const district = districts[id];

  if (
    !district ||
    !district.enabled ||
    !isValidDestination(district.phone)
  ) {
    return handleFallback(env);
  }

  return twiml(`
    ${say(
      "Please hold while we connect you " +
      "with Alcoholics Anonymous in " +
      district.name + "."
    )}

    <Dial
      callerId="${TWILIO_NUMBER}"
      answerOnBridge="true"
      timeout="30"
      action="/dial-status"
      method="POST"
    >
      <Number>${escapeXml(district.phone)}</Number>
    </Dial>
  `);
}


/* =============================================
   CALL STATUS AND FAILOVER
============================================= */

function handleDialStatus(params, env) {
  const status = params.get("DialCallStatus") || "";

  if (status === "completed" || status === "canceled") {
    return twiml("<Hangup/>");
  }

  return handleFallback(env);
}

function handleFallback(env) {
  const fallback = env.DEFAULT_FORWARD_NUMBER || "";

  if (!isValidDestination(fallback)) {
    return unavailableResponse();
  }

  return twiml(`
    ${say(
      "Please hold while we connect you " +
      "with our general Alcoholics Anonymous " +
      "answering service."
    )}

    <Dial
      callerId="${TWILIO_NUMBER}"
      answerOnBridge="true"
      timeout="30"
      action="/fallback-status"
      method="POST"
    >
      <Number>${escapeXml(fallback)}</Number>
    </Dial>
  `);
}

function handleFallbackStatus(params) {
  const status = params.get("DialCallStatus") || "";

  if (status === "completed" || status === "canceled") {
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
      "Alcoholics Anonymous near you, " +
      "or Area seventy four dot org. " +
      "If you are experiencing a medical emergency, " +
      "please call nine one one."
    )}
    <Hangup/>
  `);
}

function isValidDestination(phone) {
  return (
    /^\+1[2-9]\d{2}[2-9]\d{6}$/.test(phone || "") &&
    phone !== TWILIO_NUMBER
  );
}


/* =============================================
   TWILIO WEBHOOK VALIDATION
============================================= */

async function validateTwilio(request, params, env) {
  const signature = request.headers.get(
    "X-Twilio-Signature"
  );

  if (!signature || !env.TWILIO_AUTH_TOKEN) {
    return false;
  }

  let payload = request.url;

  const keys = [...new Set(params.keys())].sort();

  for (const key of keys) {
    const values = [...new Set(params.getAll(key))]
      .sort();

    for (const value of values) {
      payload += key + value;
    }
  }

  const encoder = new TextEncoder();

  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(env.TWILIO_AUTH_TOKEN),
    {
      name: "HMAC",
      hash: "SHA-1"
    },
    false,
    ["verify"]
  );

  try {
    const signatureBytes = Uint8Array.from(
      atob(signature),
      char => char.charCodeAt(0)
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
   TWIML RESPONSE UTILITIES
============================================= */

function say(message) {
  return (
    `<Say voice="${VOICE}">` +
    escapeXml(message) +
    "</Say>"
  );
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
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}