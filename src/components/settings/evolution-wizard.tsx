"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  QrCode,
  RefreshCw,
  ShieldAlert,
  Smartphone,
  WifiOff,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useEvents } from "@/components/use-events";
import {
  evolutionPollingDelayMs,
  isSafeQrImageSrc,
  mapEvolutionHttpError,
  type EvolutionConnectionPublic,
  type EvolutionWizardVisualState,
  type MappedEvolutionUiError,
} from "@/lib/evolution-ui";
import { EntregasCard } from "./entregas-card";

const QR_TTL_SECONDS = 45;
type ManualAction = "creating" | "refreshing_qr" | "checking_status" | "disconnecting";

async function readErrorFromResponse(res: Response): Promise<MappedEvolutionUiError> {
    const body = (await res.json().catch(() => null)) as {
      error?: { code?: string; message?: string };
    } | null;
    return mapEvolutionHttpError(res.status, body?.error?.code, body?.error?.message);
}

export type EvolutionWizardProps = {
  connection: EvolutionConnectionPublic | null;
  canManage: boolean;
  metaConnected: boolean;
  onChanged: () => void;
  /** Permite pruebas unitarias de renderizado en un estado visual específico. */
  initialStateOverride?: {
    visualState?: EvolutionWizardVisualState;
    qrBase64?: string | null;
    pairingCode?: string | null;
    errorBanner?: MappedEvolutionUiError | null;
  };
};

export function resolveBaseVisualState(
  connection: EvolutionConnectionPublic | null,
  hasQr: boolean
): EvolutionWizardVisualState {
  if (!connection) return "disconnected";
  if (connection.status === "connected") return "connected";
  if (connection.status === "reconnect_required") return "reconnect_required";
  if (connection.status === "connecting") return hasQr ? "waiting_qr" : "connecting";
  return "disconnected";
}

const STATE_BADGE: Record<
  EvolutionWizardVisualState,
  { label: string; variant: "default" | "secondary" | "success" | "warning" | "destructive" }
> = {
  disconnected: { label: "Desconectado", variant: "secondary" },
  preparing: { label: "Preparando conexión", variant: "warning" },
  waiting_qr: { label: "Esperando escaneo del QR", variant: "warning" },
  connecting: { label: "Conectando", variant: "warning" },
  connected: { label: "Conectado", variant: "success" },
  reconnect_required: { label: "Reconexión requerida", variant: "destructive" },
  temporary_error: { label: "Error temporal", variant: "warning" },
  service_unavailable: { label: "Servicio no disponible", variant: "destructive" },
};

/**
 * 076 (Fase 5) — Asistente de conexión por QR para Evolution API.
 *
 * Seguridad y ciclo de vida:
 * - Consume exclusivamente `/api/settings/evolution/*` (sin secretos ni llaves en navegador).
 * - Valida `isSafeQrImageSrc` antes de pintar `<img>`.
 * - Mantiene QR y códigos exclusivamente en memoria del componente (sin almacenamiento web persistente).
 * - Mantiene como máximo un poll en vuelo, con backoff acotado y cancelación en unmount.
 */
export function EvolutionWizard({
  connection,
  canManage,
  metaConnected,
  onChanged,
  initialStateOverride,
}: EvolutionWizardProps) {
  const [phoneInput, setPhoneInput] = useState("");
  const [qrSrc, setQrSrc] = useState<string | null>(() =>
    isSafeQrImageSrc(initialStateOverride?.qrBase64)
  );
  const [pairingCode, setPairingCode] = useState<string | null>(
    initialStateOverride?.pairingCode ?? null
  );
  const [qrSecondsLeft, setQrSecondsLeft] = useState<number>(QR_TTL_SECONDS);
  const [busyAction, setBusyAction] = useState<ManualAction | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [errorBanner, setErrorBanner] = useState<MappedEvolutionUiError | null>(
    initialStateOverride?.errorBanner ?? null
  );

  const mountedRef = useRef(true);
  const pollInFlightRef = useRef(false);
  const pollAbortRef = useRef<AbortController | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollAttemptRef = useRef(0);
  const manualAbortRef = useRef<AbortController | null>(null);
  const connectedRef = useRef(connection?.status === "connected");
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    pollAbortRef.current?.abort();
    pollAbortRef.current = null;
    pollInFlightRef.current = false;
  }, []);

  const beginManual = useCallback((action: ManualAction) => {
    if (manualAbortRef.current || !mountedRef.current) return null;
    stopPolling();
    const controller = new AbortController();
    manualAbortRef.current = controller;
    setBusyAction(action);
    return controller;
  }, [stopPolling]);

  const endManual = useCallback((controller: AbortController) => {
    if (manualAbortRef.current !== controller) return;
    manualAbortRef.current = null;
    if (mountedRef.current) setBusyAction(null);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      manualAbortRef.current?.abort();
      manualAbortRef.current = null;
      stopPolling();
    };
  }, [stopPolling]);

  // Limpia el QR inmediatamente si la conexión pasa a connected o desaparece.
  useEffect(() => {
    connectedRef.current = connection?.status === "connected";
    if (!connection?.instanceName || connection.status === "connected") {
      setQrSrc(null);
      setPairingCode(null);
      setErrorBanner(null);
      pollAttemptRef.current = 0;
      stopPolling();
    }
  }, [connection?.instanceName, connection?.status, stopPolling]);

  useEvents({
    onWhatsAppConnection: (evt) => {
      if (!mountedRef.current) return;
      connectedRef.current = evt.status === "connected";
      if (evt.status === "connected") {
        setQrSrc(null);
        setPairingCode(null);
        setErrorBanner(null);
        stopPolling();
      }
      onChangedRef.current();
    },
  });

  const applyQrPayload = useCallback(
    (payload: { base64?: string | null; pairingCode?: string | null } | null) => {
      if (!mountedRef.current || connectedRef.current || !payload) return;
      const safe = isSafeQrImageSrc(payload.base64);
      setQrSrc(safe);
      setPairingCode(
        typeof payload.pairingCode === "string" && payload.pairingCode.trim()
          ? payload.pairingCode.trim()
          : null
      );
      if (safe) {
        setQrSecondsLeft(QR_TTL_SECONDS);
      }
    },
    []
  );

  const requestQr = useCallback(
    async (opts: { signal?: AbortSignal; phone?: string; silentBusy?: boolean } = {}) => {
      if (!canManage || metaConnected) return;
      const manual = opts.silentBusy ? null : beginManual("refreshing_qr");
      if (!opts.silentBusy && !manual) return;
      const signal = manual?.signal ?? opts.signal;
      const active = () => mountedRef.current && !signal?.aborted;
      setErrorBanner(null);
      const cleanPhone = (opts.phone ?? phoneInput).replace(/\D/g, "");
      const query = cleanPhone ? `?phone=${encodeURIComponent(cleanPhone)}` : "";
      try {
        const res = await fetch(`/api/settings/evolution/qr${query}`, {
          method: "GET", cache: "no-store", signal,
        });
        if (!active()) return;
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
          if (!active()) return;
          if (res.status === 409 && body?.error?.code === "already_connected") {
            connectedRef.current = true;
            setQrSrc(null);
            setPairingCode(null);
            onChangedRef.current();
            return;
          }
          setErrorBanner(mapEvolutionHttpError(res.status, body?.error?.code, body?.error?.message));
          return;
        }
        const data = (await res.json()) as { status?: string; base64?: string | null; pairingCode?: string | null };
        if (!active()) return;
        if (data.status === "connected") {
          connectedRef.current = true;
          setQrSrc(null);
          setPairingCode(null);
        } else {
          applyQrPayload(data);
        }
        // Una renovación desde reconnect_required pasa a connecting en servidor.
        onChangedRef.current();
      } catch {
        if (active()) setErrorBanner(mapEvolutionHttpError(0, "network_error"));
      } finally {
        if (manual) endManual(manual);
      }
    },
    [applyQrPayload, beginManual, canManage, endManual, metaConnected, phoneInput]
  );

  const checkLiveStatus = useCallback(
    async (opts: { signal?: AbortSignal; silentBusy?: boolean } = {}): Promise<string | null> => {
      const manual = opts.silentBusy ? null : beginManual("checking_status");
      if (!opts.silentBusy && !manual) return null;
      const signal = manual?.signal ?? opts.signal;
      const active = () => mountedRef.current && !signal?.aborted;
      try {
        const res = await fetch("/api/settings/evolution/status", { method: "GET", cache: "no-store", signal });
        if (!active()) return null;
        if (!res.ok) {
          const mapped = await readErrorFromResponse(res);
          if (active()) setErrorBanner(mapped);
          return null;
        }
        const data = (await res.json()) as { status?: string };
        if (!active()) return null;
        setErrorBanner(null);
        if (data.status === "connected") {
          connectedRef.current = true;
          setQrSrc(null);
          setPairingCode(null);
        }
        if (data.status && data.status !== connection?.status) onChangedRef.current();
        return data.status ?? null;
      } catch {
        if (active()) setErrorBanner(mapEvolutionHttpError(0, "network_error"));
        return null;
      } finally {
        if (manual) endManual(manual);
      }
    },
    [beginManual, connection?.status, endManual]
  );

  // Polling controlado con backoff cuando esperamos escaneo o QR inicial vacío.
  const shouldPoll =
    Boolean(connection) &&
    connection?.status === "connecting" &&
    !metaConnected && busyAction === null;

  useEffect(() => {
    if (!shouldPoll) {
      stopPolling();
      return;
    }

    let cancelled = false;

    const scheduleNext = () => {
      if (cancelled || !mountedRef.current || manualAbortRef.current || connectedRef.current) return;
      const delay = evolutionPollingDelayMs(pollAttemptRef.current, Boolean(qrSrc));
      pollAttemptRef.current += 1;
      pollTimerRef.current = setTimeout(() => {
        void tick();
      }, delay);
    };

    const tick = async () => {
      if (cancelled || !mountedRef.current || pollInFlightRef.current || manualAbortRef.current || connectedRef.current) return;
      pollInFlightRef.current = true;
      const controller = new AbortController();
      pollAbortRef.current = controller;
      try {
        const liveStatus = await checkLiveStatus({
          signal: controller.signal,
          silentBusy: true,
        });
        if (cancelled || !mountedRef.current || controller.signal.aborted) return;
        if (liveStatus === "connected") {
          setQrSrc(null);
          setPairingCode(null);
          onChangedRef.current();
          return;
        }
        if (canManage && liveStatus === "connecting" && !qrSrc && !pairingCode) {
          await requestQr({ signal: controller.signal, silentBusy: true });
        }
      } finally {
        if (pollAbortRef.current === controller) {
          pollAbortRef.current = null;
          pollInFlightRef.current = false;
          if (!cancelled && !controller.signal.aborted && mountedRef.current) scheduleNext();
        }
      }
    };

    // Si acaba de crearse con QR inicialmente vacío, intenta obtener el QR enseguida.
    pollTimerRef.current = setTimeout(
      () => void tick(),
      qrSrc ? evolutionPollingDelayMs(0, true) : 1200
    );

    return () => {
      cancelled = true;
      stopPolling();
    };
  }, [canManage, checkLiveStatus, pairingCode, qrSrc, requestQr, shouldPoll, stopPolling]);

  // Contador regresivo visual de vigencia aproximada del QR.
  useEffect(() => {
    if (!qrSrc || connection?.status === "connected") return;
    const t = setInterval(() => {
      setQrSecondsLeft((s) => (s > 0 ? s - 1 : 0));
    }, 1000);
    return () => clearInterval(t);
  }, [connection?.status, qrSrc]);

  async function createInstance() {
    if (!canManage || metaConnected || busyAction) return;
    const cleanPhone = phoneInput.replace(/\D/g, "");
    if (cleanPhone && (cleanPhone.length < 7 || cleanPhone.length > 15)) {
      setErrorBanner({
        kind: "temporary_error",
        visualState: "temporary_error",
        message: "El teléfono opcional para código de vinculación debe tener entre 7 y 15 dígitos.",
        retryable: false,
      });
      return;
    }

    const controller = beginManual("creating");
    if (!controller) return;
    const active = () => mountedRef.current && !controller.signal.aborted;
    setErrorBanner(null);
    setQrSrc(null);
    setPairingCode(null);
    pollAttemptRef.current = 0;

    try {
      const res = await fetch("/api/settings/evolution/instance", {
        method: "POST",
        signal: controller.signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(cleanPhone ? { phoneNumber: cleanPhone } : {}),
      });
      if (!active()) return;
      if (!res.ok) {
        const mapped = await readErrorFromResponse(res);
        if (active()) setErrorBanner(mapped);
        return;
      }
      const data = (await res.json()) as {
        status?: string;
        qr?: { base64?: string | null; pairingCode?: string | null } | null;
      };
      if (!active()) return;
      applyQrPayload(data.qr ?? null);
      onChangedRef.current();
    } catch {
      if (!active()) return;
      setErrorBanner(mapEvolutionHttpError(0, "network_error"));
    } finally {
      endManual(controller);
    }
  }

  async function disconnectInstance() {
    if (!canManage || busyAction) return;
    const controller = beginManual("disconnecting");
    if (!controller) return;
    const active = () => mountedRef.current && !controller.signal.aborted;
    setErrorBanner(null);
    try {
      const res = await fetch("/api/settings/evolution/instance", {
        method: "DELETE",
        signal: controller.signal,
      });
      if (!active()) return;
      if (!res.ok) {
        const mapped = await readErrorFromResponse(res);
        if (active()) setErrorBanner(mapped);
        return;
      }
      setConfirmDisconnect(false);
      setQrSrc(null);
      setPairingCode(null);
      onChangedRef.current();
    } catch {
      if (!active()) return;
      setErrorBanner(mapEvolutionHttpError(0, "network_error"));
    } finally {
      endManual(controller);
    }
  }

  const baseState = resolveBaseVisualState(connection, Boolean(qrSrc));
  const visualState: EvolutionWizardVisualState =
    initialStateOverride?.visualState ??
    (busyAction === "creating"
      ? "preparing"
      : errorBanner
        ? errorBanner.visualState
        : baseState);
  const badge = STATE_BADGE[visualState];

  return (
    <div className="space-y-6" data-testid="evolution-wizard" data-state={visualState}>
      {metaConnected && !connection && (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-lg border border-warning-soft bg-warning-tint p-4 text-sm text-warning-text"
        >
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            <p className="font-medium">WhatsApp Cloud API (Meta) está conectado actualmente.</p>
            <p className="opacity-90">
              Para evitar envíos duplicados, una organización solo puede usar un proveedor a la vez.
              Desconecta Meta primero si quieres cambiar a Evolution API; tus conversaciones se
              conservan.
            </p>
          </div>
        </div>
      )}

      {connection?.status === "connected" && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-success-soft bg-success-tint p-4">
          <CheckCircle2 className="h-5 w-5 shrink-0 text-success" />
          <div className="min-w-[12rem] flex-1 text-sm">
            <p className="font-medium text-success-text">
              Número conectado: {connection.phoneNumber ?? connection.instanceName}
            </p>
            <p className="text-success-text opacity-80">
              {connection.profileName ? `${connection.profileName} · ` : ""}
              Sesión activa en Evolution API (sin límite de 24 h)
            </p>
          </div>
          <Badge variant={badge.variant}>{badge.label}</Badge>
          {canManage && (
            <Button
              variant="outline"
              size="sm"
              disabled={Boolean(busyAction)}
              onClick={() => void checkLiveStatus()}
            >
              <RefreshCw
                className={busyAction === "checking_status" ? "h-4 w-4 animate-spin" : "h-4 w-4"}
              />
              {busyAction === "checking_status" ? "Consultando…" : "Consultar estado"}
            </Button>
          )}
        </div>
      )}

      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2">
              <QrCode className="h-5 w-5 text-primary" />
              Conexión por Evolution API (Código QR)
            </CardTitle>
            <Badge variant={badge.variant}>{badge.label}</Badge>
          </div>
          <CardDescription>
            Vincula tu WhatsApp escaneando un código QR desde tu teléfono. Las credenciales de la
            instancia se cifran y nunca salen del servidor.
          </CardDescription>
        </CardHeader>

        <CardContent className="space-y-4">
          {errorBanner && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-danger-soft bg-danger-tint p-3 text-sm text-danger-text"
            >
              {visualState === "service_unavailable" ? (
                <WifiOff className="mt-0.5 h-4 w-4 shrink-0" />
              ) : (
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              )}
              <span>{errorBanner.message}</span>
            </div>
          )}

          {visualState === "preparing" && (
            <div
              role="status"
              className="flex items-center gap-2.5 rounded-lg border bg-subtle p-4 text-sm text-text-2"
            >
              <Loader2 className="h-4 w-4 animate-spin text-primary" />
              <span>Preparando instancia aislada y generando el código QR…</span>
            </div>
          )}

          {connection?.status === "reconnect_required" && (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-danger-soft bg-danger-tint p-4 text-sm text-danger-text"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <div>
                  <p className="font-medium">La sesión de WhatsApp necesita reconexión.</p>
                  <p className="opacity-85">
                    Genera un código QR nuevo y vuelve a escanearlo desde Dispositivos vinculados.
                  </p>
                </div>
              </div>
              {canManage && (
                <Button
                  size="sm"
                  disabled={Boolean(busyAction)}
                  onClick={() => void requestQr()}
                >
                  <RefreshCw className="h-4 w-4" />
                  Reconectar con QR
                </Button>
              )}
            </div>
          )}

          {!connection && visualState !== "preparing" && (
            <div className="space-y-4">
              {!canManage ? (
                <p className="text-sm text-muted-foreground">
                  Solo quien administra la cuenta puede crear o desconectar una instancia de
                  Evolution.
                </p>
              ) : (
                <>
                  <div className="max-w-sm space-y-1.5">
                    <Label htmlFor="evo-pairing-phone">
                      Teléfono para código de vinculación{" "}
                      <span className="font-normal text-muted-foreground">(opcional)</span>
                    </Label>
                    <Input
                      id="evo-pairing-phone"
                      inputMode="numeric"
                      autoComplete="off"
                      placeholder="Ej. 5215512345678"
                      value={phoneInput}
                      disabled={Boolean(busyAction) || metaConnected}
                      onChange={(e) => setPhoneInput(e.target.value.replace(/\D/g, ""))}
                    />
                    <p className="text-xs text-muted-foreground">
                      Solo dígitos con código de país (7 a 15). Si lo dejas vacío, vincularás solo
                      con QR.
                    </p>
                  </div>

                  <Button
                    disabled={Boolean(busyAction) || metaConnected}
                    onClick={() => void createInstance()}
                  >
                    <QrCode className="h-4 w-4" />
                    Crear instancia y generar QR
                  </Button>
                </>
              )}
            </div>
          )}

          {connection && connection.status !== "connected" && (
            <div className="space-y-4 rounded-lg border bg-background p-4">
              {qrSrc ? (
                <div className="flex flex-col items-center gap-3 sm:flex-row sm:items-start sm:gap-6">
                  <div className="rounded-lg border bg-white p-3 shadow-sm">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={qrSrc}
                      alt="Código QR para vincular WhatsApp en Evolution API"
                      className="h-52 w-52 object-contain"
                    />
                  </div>
                  <div className="flex-1 space-y-2 text-sm">
                    <p className="font-medium">Escanea este código desde tu WhatsApp</p>
                    <p className="text-xs text-muted-foreground">
                      Abre WhatsApp en tu teléfono → Dispositivos vinculados → Vincular un dispositivo.
                    </p>
                    <p className="font-mono text-xs text-text-3" role="status">
                      {qrSecondsLeft > 0
                        ? `QR vigente (~${qrSecondsLeft} s antes de expirar)`
                        : "El QR puede haber expirado; actualízalo si no escanea."}
                    </p>
                    {pairingCode && (
                      <div className="rounded-md border bg-subtle px-3 py-2 text-xs">
                        <span className="inline-flex items-center gap-1.5 font-medium text-text-2">
                          <Smartphone className="h-3.5 w-3.5" /> Código de vinculación:
                        </span>{" "}
                        <code className="font-mono font-semibold tracking-wider text-foreground">
                          {pairingCode}
                        </code>
                      </div>
                    )}
                    {canManage && (
                      <div className="flex flex-wrap gap-2 pt-1">
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={Boolean(busyAction)}
                          onClick={() => void requestQr()}
                        >
                          <RefreshCw
                            className={
                              busyAction === "refreshing_qr" ? "h-4 w-4 animate-spin" : "h-4 w-4"
                            }
                          />
                          {busyAction === "refreshing_qr" ? "Actualizando QR…" : "Actualizar QR"}
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={Boolean(busyAction)}
                          onClick={() => void checkLiveStatus()}
                        >
                          {busyAction === "checking_status" ? "Consultando…" : "Consultar estado"}
                        </Button>
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
                  <div className="flex items-center gap-2 text-text-2">
                    <Loader2 className="h-4 w-4 animate-spin text-primary" />
                    <span>
                      {visualState === "waiting_qr" || visualState === "connecting"
                        ? "QR todavía no disponible; esperando respuesta de WhatsApp…"
                        : "Sin código QR activo en este momento."}
                    </span>
                  </div>
                  {pairingCode && (
                    <div className="rounded-md border bg-subtle px-3 py-2 text-xs">
                      Código de vinculación: <code className="font-mono font-semibold">{pairingCode}</code>
                    </div>
                  )}
                  {canManage && (
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={Boolean(busyAction)}
                        onClick={() => void requestQr()}
                      >
                        <RefreshCw
                          className={
                            busyAction === "refreshing_qr" ? "h-4 w-4 animate-spin" : "h-4 w-4"
                          }
                        />
                        {busyAction === "refreshing_qr" ? "Solicitando QR…" : "Generar / renovar QR"}
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={Boolean(busyAction)}
                        onClick={() => void checkLiveStatus()}
                      >
                        {busyAction === "checking_status" ? "Consultando…" : "Consultar estado"}
                      </Button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {connection && canManage && (
            <div className="border-t pt-3">
              {!confirmDisconnect ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={Boolean(busyAction)}
                  onClick={() => setConfirmDisconnect(true)}
                >
                  Desconectar Evolution
                </Button>
              ) : (
                <div className="flex flex-wrap items-center gap-2 rounded-md border border-danger-soft bg-danger-tint p-3 text-xs">
                  <span className="flex-1 text-danger-text">
                    Dejarás de recibir y enviar por Evolution y se cerrará la sesión en el servidor.
                    Tus conversaciones, contactos y leads se conservan.
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busyAction === "disconnecting"}
                    onClick={() => setConfirmDisconnect(false)}
                  >
                    Cancelar
                  </Button>
                  <Button
                    variant="destructive"
                    size="sm"
                    disabled={busyAction === "disconnecting"}
                    onClick={() => void disconnectInstance()}
                  >
                    {busyAction === "disconnecting" ? "Desconectando…" : "Sí, desconectar"}
                  </Button>
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {connection && <EntregasCard />}
    </div>
  );
}
