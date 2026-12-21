"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AlertTriangle, Send } from "lucide-react";
import type { TemplateDto } from "@/lib/types";
import {
  parseSendFailure,
  resolveIntentIdempotencyKey,
  type SendIntentState,
} from "@/lib/send-idempotency";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

/** Cuenta {{1}}..{{n}} igual que el servidor, para pedir sus valores. */
function countVariables(body: string): number {
  const found = new Set(
    Array.from(body.matchAll(/\{\{\s*(\d+)\s*\}\}/g)).map((m) => m[1])
  );
  return found.size;
}

/**
 * Abrir conversación con quien nunca ha escrito.
 *
 * - Con Meta Cloud API: exige plantilla aprobada (regla de Meta).
 * - Con Evolution API (`templatesSupported === false`): permite enviar un mensaje
 *   de texto libre con `Idempotency-Key` persistido y manejo explícito de
 *   resultados inciertos sin reenvío automático duplicado.
 */
export function StartConversation({
  contactId,
  onStarted,
  initialTemplatesSupported,
}: {
  contactId: string;
  onStarted: (conversationId: string) => void;
  initialTemplatesSupported?: boolean;
}) {
  const [templates, setTemplates] = useState<TemplateDto[] | null>(
    initialTemplatesSupported === false ? [] : null
  );
  const [templatesSupported, setTemplatesSupported] = useState<boolean>(
    initialTemplatesSupported ?? true
  );
  const [templateId, setTemplateId] = useState("");
  const [vars, setVars] = useState<string[]>([]);
  const [freeText, setFreeText] = useState("");
  const [enviando, setEnviando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [uncertainWarning, setUncertainWarning] = useState<string | null>(null);
  const intentRef = useRef<SendIntentState | null>(null);
  const sendingTextRef = useRef(false);

  useEffect(() => {
    if (initialTemplatesSupported === false) {
      setTemplatesSupported(false);
      setTemplates([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      const res = await fetch("/api/templates").catch(() => null);
      if (cancelled) return;
      if (!res?.ok) {
        setTemplates([]);
        return;
      }
      const data = (await res.json()) as {
        templates: TemplateDto[];
        templatesSupported?: boolean;
      };
      const supported = data.templatesSupported !== false;
      setTemplatesSupported(supported);
      const aprobadas = (data.templates ?? []).filter((t) => t.status === "approved");
      setTemplates(aprobadas);
      setTemplateId(aprobadas[0]?.id ?? "");
    })();
    return () => {
      cancelled = true;
    };
  }, [initialTemplatesSupported]);

  const elegida = templates?.find((t) => t.id === templateId) ?? null;
  const nVars = elegida ? countVariables(elegida.body) : 0;

  async function enviarPlantilla() {
    setEnviando(true);
    setError(null);
    const res = await fetch(`/api/contacts/${contactId}/start-conversation`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        templateId,
        variables: nVars > 0 ? vars.slice(0, nVars) : undefined,
      }),
    }).catch(() => null);
    setEnviando(false);
    const data = (await res?.json().catch(() => null)) as
      | { error?: { message?: string }; conversationId?: string }
      | null;
    if (!res?.ok) {
      setError(data?.error?.message ?? "No se pudo iniciar la conversación");
      return;
    }
    onStarted(data?.conversationId ?? "");
  }

  async function enviarTextoLibre() {
    const text = freeText.trim();
    if (!text || enviando || uncertainWarning || sendingTextRef.current) return;
    sendingTextRef.current = true;

    const intent = resolveIntentIdempotencyKey(
      intentRef.current,
      `start:${contactId}:${text}`,
      "start"
    );
    intentRef.current = intent;

    setEnviando(true);
    setError(null);
    const res = await fetch(`/api/contacts/${contactId}/start-conversation`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Idempotency-Key": intent.key,
      },
      body: JSON.stringify({ text }),
    }).catch(() => null);
    if (!res) {
      setEnviando(false);
      sendingTextRef.current = false;
      setError("No se pudo conectar con el servidor. Tu mensaje sigue listo para reintentar.");
      return;
    }

    const data = (await res.json().catch(() => null)) as
      | { error?: unknown; conversationId?: string }
      | null;

    setEnviando(false);
    sendingTextRef.current = false;
    if (!res.ok) {
      const failure = parseSendFailure(res.status, data);
      if (failure.uncertain) {
        intentRef.current = {
          ...intent,
          uncertain: true,
          attemptId: failure.attemptId,
          messageId: failure.messageId,
        };
        setUncertainWarning(failure.message);
        return;
      }
      if (!failure.retryable) {
        intentRef.current = null;
      }
      setError(failure.message);
      return;
    }

    intentRef.current = null;
    setFreeText("");
    onStarted(data?.conversationId ?? "");
  }

  if (templates === null) {
    return <p className="text-xs text-text-3">Comprobando proveedor de WhatsApp…</p>;
  }

  if (!templatesSupported) {
    return (
      <div className="space-y-2.5" data-testid="start-conversation-evolution">
        <p className="text-xs text-text-3">
          Tu organización opera con Evolution API: escribe un mensaje directo para abrir la
          conversación sin necesitar plantilla aprobada.
        </p>
        <Textarea
          rows={3}
          value={freeText}
          disabled={enviando || Boolean(uncertainWarning)}
          aria-label="Mensaje inicial"
          placeholder="Escribe el primer mensaje para este contacto…"
          onChange={(e) => {
            setFreeText(e.target.value);
            setError(null);
          }}
        />
        {uncertainWarning ? (
          <div
            role="alert"
            className="space-y-2 rounded-md border border-warning-soft bg-warning-tint p-2.5 text-xs text-warning-text"
          >
            <p className="flex items-start gap-1.5 font-medium">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{uncertainWarning}</span>
            </p>
            <div className="flex flex-wrap gap-2">
              <Link href={`/inbox?contact=${contactId}`}>
                <Button size="sm" variant="outline">
                  Ir a revisar en Bandeja
                </Button>
              </Link>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  if (intentRef.current) intentRef.current = { ...intentRef.current, uncertain: false };
                  setUncertainWarning(null);
                }}
              >
                Ya lo verifiqué
              </Button>
            </div>
          </div>
        ) : (
          <Button
            size="sm"
            disabled={enviando || !freeText.trim()}
            onClick={() => void enviarTextoLibre()}
          >
            <Send className="mr-1.5 h-3.5 w-3.5" strokeWidth={1.7} />
            {enviando ? "Enviando…" : "Enviar e iniciar conversación"}
          </Button>
        )}
        {error && (
          <p role="alert" className="text-xs text-danger-text">
            {error}
          </p>
        )}
      </div>
    );
  }

  if (templates.length === 0) {
    return (
      <div className="rounded-md border border-dashed bg-subtle px-3 py-2.5">
        <p className="text-[13px]">
          Esta persona nunca te ha escrito, así que WhatsApp solo permite
          contactarla con una <strong>plantilla aprobada</strong>, y todavía no
          tienes ninguna.
        </p>
        <Link href="/settings/templates">
          <Button size="sm" variant="secondary" className="mt-2">
            Ir a plantillas
          </Button>
        </Link>
      </div>
    );
  }

  return (
    <div className="space-y-2" data-testid="start-conversation-meta">
      <p className="text-xs text-text-3">
        Nunca te ha escrito: para iniciar hay que usar una plantilla aprobada.
      </p>
      <select
        value={templateId}
        onChange={(e) => {
          setTemplateId(e.target.value);
          setVars([]);
        }}
        aria-label="Plantilla para iniciar"
        className="h-9 w-full rounded-md border border-input bg-card px-2 text-sm"
      >
        {templates.map((t) => (
          <option key={t.id} value={t.id}>
            {t.name} ({t.language})
          </option>
        ))}
      </select>

      {elegida && (
        <p className="rounded-md border bg-subtle px-3 py-2 text-[12px] text-text-2">
          {elegida.body}
        </p>
      )}

      {Array.from({ length: nVars }, (_, i) => (
        <Input
          key={i}
          value={vars[i] ?? ""}
          aria-label={`Valor de la variable ${i + 1}`}
          placeholder={`Valor de {{${i + 1}}}`}
          onChange={(e) => {
            const next = [...vars];
            next[i] = e.target.value;
            setVars(next);
          }}
        />
      ))}

      <Button
        size="sm"
        disabled={enviando || !templateId || vars.slice(0, nVars).some((v) => !v?.trim())}
        onClick={() => void enviarPlantilla()}
      >
        <Send className="mr-1.5 h-3.5 w-3.5" strokeWidth={1.7} />
        {enviando ? "Enviando…" : "Iniciar conversación"}
      </Button>
      {error && <p className="text-xs text-danger-text">{error}</p>}
    </div>
  );
}
