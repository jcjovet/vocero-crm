import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { leerConfigEvolution } from "@/server/evolution/config";
import {
  connectInstance,
  createInstance,
  deleteInstance,
  EvolutionApiError,
  fetchInstanceByName,
  getConnectionState,
  logoutInstance,
  normalizeEvolutionState,
  setWebhook,
} from "@/server/evolution/client";

/**
 * 076 — Pruebas unitarias del cliente HTTP y configuración de Evolution API v2.
 * Todo corre con mocks de `fetch`, sin red ni servidor Evolution real.
 */

const ENV_VALID = {
  EVOLUTION: "on",
  EVOLUTION_API_URL: "https://evo.ejemplo.test/",
  EVOLUTION_API_KEY: "evo-global-secret-key-xyz",
};

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("leerConfigEvolution", () => {
  it("devuelve active: false cuando EVOLUTION no es `on`", () => {
    expect(leerConfigEvolution({ ...ENV_VALID, EVOLUTION: undefined })).toEqual({
      active: false,
      reason: "disabled",
    });
    expect(leerConfigEvolution({ ...ENV_VALID, EVOLUTION: "true" })).toEqual({
      active: false,
      reason: "disabled",
    });
  });

  it("rechaza configuración incompleta o URLs inseguras", () => {
    expect(leerConfigEvolution({ EVOLUTION: "on" })).toEqual({
      active: false,
      reason: "missing_url",
    });
    expect(
      leerConfigEvolution({ EVOLUTION: "on", EVOLUTION_API_URL: "ftp://evo.test" })
    ).toEqual({ active: false, reason: "invalid_url" });
    expect(
      leerConfigEvolution({
        EVOLUTION: "on",
        EVOLUTION_API_URL: "https://user:pass@evo.test",
        EVOLUTION_API_KEY: "k",
      })
    ).toEqual({ active: false, reason: "invalid_url" });
    expect(
      leerConfigEvolution({
        EVOLUTION: "on",
        EVOLUTION_API_URL: "https://evo.test/?token=abc",
        EVOLUTION_API_KEY: "k",
      })
    ).toEqual({ active: false, reason: "invalid_url" });
    expect(
      leerConfigEvolution({
        EVOLUTION: "on",
        EVOLUTION_API_URL: "https://evo.test",
        EVOLUTION_API_KEY: "   ",
      })
    ).toEqual({ active: false, reason: "missing_api_key" });
  });

  it("normaliza baseUrl quitando barras finales y admite http/https", () => {
    expect(leerConfigEvolution(ENV_VALID)).toEqual({
      active: true,
      baseUrl: "https://evo.ejemplo.test",
      host: "evo.ejemplo.test",
      apiKey: "evo-global-secret-key-xyz",
      webhookToken: null,
    });
    expect(
      leerConfigEvolution({
        EVOLUTION: "on",
        EVOLUTION_API_URL: "http://evolution:8080/v2/",
        EVOLUTION_API_KEY: "k",
      })
    ).toMatchObject({
      active: true,
      baseUrl: "http://evolution:8080/v2",
      host: "evolution:8080",
    });
  });
});

describe("cliente HTTP Evolution API v2", () => {
  it("createInstance construye POST /instance/create con apikey y extrae token + QR", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          instance: {
            instanceName: "vocero_org1_abc",
            instanceId: "inst-uuid-1",
            status: "created",
          },
          hash: "inst-token-secreto-123",
          qrcode: {
            base64: "data:image/png;base64,AAA",
            code: "2@qr",
            pairingCode: "PAIR123",
          },
        }),
        { status: 201 }
      )
    );

    const res = await createInstance(
      { instanceName: "vocero_org1_abc", number: "5215512345678" },
      { env: ENV_VALID }
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://evo.ejemplo.test/instance/create");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("manual");
    expect((init?.headers as Record<string, string>).apikey).toBe(
      ENV_VALID.EVOLUTION_API_KEY
    );
    expect(JSON.parse(String(init?.body))).toEqual({
      instanceName: "vocero_org1_abc",
      qrcode: true,
      integration: "WHATSAPP-BAILEYS",
      number: "5215512345678",
    });
    expect(res).toEqual({
      instanceName: "vocero_org1_abc",
      instanceId: "inst-uuid-1",
      token: "inst-token-secreto-123",
      rawStatus: "created",
      qrcode: {
        base64: "data:image/png;base64,AAA",
        code: "2@qr",
        pairingCode: "PAIR123",
        count: null,
      },
    });
  });

  it("createInstance acepta hash.apikey (subversión v2) y falla si no viene token", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          instance: { instanceName: "vocero_org1_abc" },
          hash: { apikey: "nested-instance-token" },
        }),
        { status: 201 }
      )
    );
    const ok = await createInstance(
      { instanceName: "vocero_org1_abc" },
      { env: ENV_VALID }
    );
    expect(ok.token).toBe("nested-instance-token");

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          instance: { instanceName: "vocero_org1_abc" },
        }),
        { status: 201 }
      )
    );
    await expect(
      createInstance({ instanceName: "vocero_org1_abc" }, { env: ENV_VALID })
    ).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("connectInstance soporta formato plano y anidado bajo qrcode", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          qrcode: { base64: "data:image/png;base64,NESTED", code: "2@nested" },
          pairingCode: "XYZ9",
        }),
        { status: 200 }
      )
    );
    const res = await connectInstance("vocero_a", {
      env: ENV_VALID,
      number: "5215500001111",
    });
    expect(fetchMock.mock.calls[0]![0]).toBe(
      "https://evo.ejemplo.test/instance/connect/vocero_a?number=5215500001111"
    );
    expect(res).toEqual({
      base64: "data:image/png;base64,NESTED",
      code: "2@nested",
      pairingCode: "XYZ9",
      count: null,
      rawState: null,
    });
  });

  it("getConnectionState, setWebhook, logoutInstance y deleteInstance usan los métodos y rutas exactos", async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ instance: { instanceName: "vocero_a", state: "open" } }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ webhook: {} }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: "SUCCESS" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: "SUCCESS" }), { status: 200 }));

    const state = await getConnectionState("vocero_a", { env: ENV_VALID });
    expect(state).toEqual({
      instanceName: "vocero_a",
      rawState: "open",
      status: "connected",
    });

    await setWebhook(
      "vocero_a",
      {
        enabled: true,
        url: "https://crm.test/api/webhooks/evolution/tok",
        byEvents: false,
        base64: false,
        headers: { "x-vocero-webhook-secret": "sec" },
        events: ["MESSAGES_UPSERT"],
      },
      { env: ENV_VALID }
    );
    await logoutInstance("vocero_a", { env: ENV_VALID });
    await deleteInstance("vocero_a", { env: ENV_VALID });

    expect(fetchMock.mock.calls[0]![1]?.method).toBe("GET");
    expect(fetchMock.mock.calls[1]![0]).toBe("https://evo.ejemplo.test/webhook/set/vocero_a");
    expect(fetchMock.mock.calls[1]![1]?.method).toBe("POST");
    expect(fetchMock.mock.calls[2]![0]).toBe("https://evo.ejemplo.test/instance/logout/vocero_a");
    expect(fetchMock.mock.calls[2]![1]?.method).toBe("DELETE");
    expect(fetchMock.mock.calls[3]![0]).toBe("https://evo.ejemplo.test/instance/delete/vocero_a");
    expect(fetchMock.mock.calls[3]![1]?.method).toBe("DELETE");
  });

  it("bloquea redirecciones 3xx para no filtrar apikey", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "https://otro.host" } })
    );

    await expect(
      getConnectionState("vocero_a", { env: ENV_VALID })
    ).rejects.toMatchObject({
      code: "redirect_blocked",
      status: 302,
      retryable: false,
    });
  });

  it("maneja timeout y cancelación externa vía AbortSignal", async () => {
    fetchMock.mockImplementationOnce((_url, init) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    });

    await expect(
      getConnectionState("vocero_a", { env: ENV_VALID, timeoutMs: 20 })
    ).rejects.toMatchObject({
      code: "timeout",
      retryable: true,
    });

    const controller = new AbortController();
    fetchMock.mockImplementationOnce((_url, init) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    });
    const p = getConnectionState("vocero_a", {
      env: ENV_VALID,
      timeoutMs: 5000,
      signal: controller.signal,
    });
    controller.abort();
    await expect(p).rejects.toMatchObject({
      code: "aborted",
      retryable: false,
    });
  });

  it("maneja errores HTTP y JSON inválido sin exponer la Global API Key", async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: "bad key" }), { status: 401 })
      )
      .mockResolvedValueOnce(new Response("<html>502</html>", { status: 502 }))
      .mockResolvedValueOnce(new Response("no-json{{{", { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ unexpected: true }), { status: 200 }));

    const err401 = await getConnectionState("vocero_a", { env: ENV_VALID }).catch(
      (e: unknown) => e
    );
    expect(err401).toBeInstanceOf(EvolutionApiError);
    if (err401 instanceof EvolutionApiError) {
      expect(err401.code).toBe("unauthorized");
      expect(err401.message).not.toContain(ENV_VALID.EVOLUTION_API_KEY);
    }

    await expect(
      getConnectionState("vocero_a", { env: ENV_VALID })
    ).rejects.toMatchObject({ code: "http_error", status: 502, retryable: true });

    await expect(
      getConnectionState("vocero_a", { env: ENV_VALID })
    ).rejects.toMatchObject({ code: "invalid_json" });

    await expect(
      getConnectionState("vocero_a", { env: ENV_VALID })
    ).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("no realiza solicitudes remotas si configuración está incompleta", async () => {
    await expect(
      getConnectionState("vocero_a", { env: { EVOLUTION: "on" } })
    ).rejects.toMatchObject({ code: "not_configured" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("soporta fixtures exactos de evoapicloud/evolution-api:v2.3.7 y resguarda reglas v2.3.7", async () => {
    // 1. /instance/create v2.3.7 con qrcode inicial vacío ({ count: 0, base64: "", code: "" })
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          instance: {
            instanceName: "vocero_org1_v237",
            instanceId: "7a1d8b54-3e20-41fb-9a10-1234567890ab",
            integration: "WHATSAPP-BAILEYS",
            webhookWaBusiness: null,
            accessTokenWaBusiness: "",
            status: "connecting",
          },
          hash: "9F8E7D6C-5B4A-3210-ABCD-EF0123456789",
          webhook: {},
          websocket: {},
          rabbitmq: {},
          sqs: {},
          settings: {
            rejectCall: false,
            groupsIgnore: false,
            alwaysOnline: false,
            readMessages: false,
            readStatus: false,
            syncFullHistory: false,
          },
          qrcode: { count: 0, base64: "", code: "" },
        }),
        { status: 201 }
      )
    );
    const created = await createInstance(
      { instanceName: "vocero_org1_v237" },
      { env: ENV_VALID }
    );
    expect(created).toEqual({
      instanceName: "vocero_org1_v237",
      instanceId: "7a1d8b54-3e20-41fb-9a10-1234567890ab",
      token: "9F8E7D6C-5B4A-3210-ABCD-EF0123456789",
      rawStatus: "connecting",
      qrcode: null,
    });

    // 2. /instance/connect v2.3.7 cuando ya está conectado
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          instance: { instanceName: "vocero_org1_v237", state: "open" },
        }),
        { status: 200 }
      )
    );
    const alreadyOpen = await connectInstance("vocero_org1_v237", { env: ENV_VALID });
    expect(alreadyOpen.rawState).toBe("open");
    expect(alreadyOpen.base64).toBeNull();

    // 3. /instance/logout y /instance/delete con respuesta v2.3.7 y manejo de error: true
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: "SUCCESS",
            error: false,
            response: { message: "Instance logged out" },
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: "SUCCESS",
            error: false,
            response: { message: "Instance deleted" },
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: "ERROR", error: true }), { status: 200 })
      );

    await logoutInstance("vocero_org1_v237", { env: ENV_VALID });
    await deleteInstance("vocero_org1_v237", { env: ENV_VALID });
    await expect(
      logoutInstance("vocero_org1_v237", { env: ENV_VALID })
    ).rejects.toMatchObject({ code: "http_error" });

    // 4. Guardia contra bug de espacios en v2.3.7 y clave reservada jwt_key
    await expect(
      createInstance({ instanceName: "vocero_org1_v237 " }, { env: ENV_VALID })
    ).rejects.toMatchObject({ code: "invalid_response" });

    await expect(
      setWebhook(
        "vocero_org1_v237",
        {
          enabled: true,
          url: "https://crm.test/api/webhooks/evolution/tok",
          byEvents: false,
          base64: false,
          headers: { jwt_key: "no-usar" },
          events: ["MESSAGES_UPSERT"],
        },
        { env: ENV_VALID }
      )
    ).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("fetchInstanceByName consulta /instance/fetchInstances v2.3.7 sin exponer ni adoptar tokens", async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            {
              id: "inst-id-v237",
              name: "vocero_org1_v237",
              connectionStatus: "open",
              ownerJid: "5215512345678@s.whatsapp.net",
              profileName: "Ferretería",
              token: "NO-ADOPTAR-ESTE-TOKEN",
            },
          ]),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(new Response("[]", { status: 200 }))
      .mockResolvedValueOnce(new Response("{}", { status: 404 }));

    const found = await fetchInstanceByName("vocero_org1_v237", { env: ENV_VALID });
    expect(fetchMock.mock.calls[0]![0]).toBe(
      "https://evo.ejemplo.test/instance/fetchInstances?instanceName=vocero_org1_v237"
    );
    expect(found).toEqual({
      instanceName: "vocero_org1_v237",
      instanceId: "inst-id-v237",
      rawStatus: "open",
      ownerJid: "5215512345678@s.whatsapp.net",
      profileName: "Ferretería",
    });
    expect(JSON.stringify(found)).not.toContain("NO-ADOPTAR-ESTE-TOKEN");

    expect(await fetchInstanceByName("vocero_org1_v237", { env: ENV_VALID })).toBeNull();
    expect(await fetchInstanceByName("vocero_org1_v237", { env: ENV_VALID })).toBeNull();
  });
});

describe("normalizeEvolutionState", () => {
  it("mapea correctamente estados Evolution v2 y razones de cierre", () => {
    expect(normalizeEvolutionState("open")).toBe("connected");
    expect(normalizeEvolutionState("connecting")).toBe("connecting");
    expect(normalizeEvolutionState("close")).toBe("disconnected");
    expect(normalizeEvolutionState("closed")).toBe("disconnected");
    expect(normalizeEvolutionState("close", { statusReason: 401 })).toBe(
      "reconnect_required"
    );
    expect(normalizeEvolutionState("close", { statusReason: "loggedOut" })).toBe(
      "reconnect_required"
    );
    expect(normalizeEvolutionState("unknown_state")).toBe("reconnect_required");
  });
});
