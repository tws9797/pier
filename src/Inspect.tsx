import { displayState, displayError } from "./locale";
import { useI18n } from "./i18n";
import { useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import * as api from "./api";
import { timeAgo } from "./ui";

/** A time from the engine, or nothing for its "never" value (year 1). */
function when(value: unknown, zh: boolean, locale: string) {
  const date = typeof value === "string" ? new Date(value) : null;
  if (!date || isNaN(date.getTime()) || date.getFullYear() < 1971) return null;
  return `${timeAgo(date, zh)} (${date.toLocaleString(locale)})`;
}

function Section({ title, empty, children }: { title: string; empty?: string; children?: ReactNode }) {
  const { t } = useI18n();
  const has = Array.isArray(children) ? children.some(Boolean) : Boolean(children);
  return (
    <section>
      <h3>{title}</h3>
      {has ? <dl>{children}</dl> : <p className="muted">{empty ?? t("None")}</p>}
    </section>
  );
}

function Field({ name, children }: { name: string; children: ReactNode }) {
  if (children === null || children === undefined || children === "") return null;
  return (
    <>
      <dt>{name}</dt>
      <dd>{children}</dd>
    </>
  );
}

/** What `docker inspect` says about a container, laid out for reading. */
export function Inspect({ distro, id, state: rowState }: { distro: string; id: string; state: string }) {
  const { t, zh, locale } = useI18n();
  const [info, setInfo] = useState<api.Inspect | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);

  // React Activity preserves state when navigating away. Re-mask on hide
  // and when switching windows, even if this container stays selected.
  useLayoutEffect(() => {
    const hide = () => setRevealed(null);
    window.addEventListener("blur", hide);
    return () => {
      window.removeEventListener("blur", hide);
      hide();
    };
  }, [distro, id]);

  // Only render the one field the user requested. Never put masked text
  // in a hidden element, tooltip or accessibility label.
  function privateValue(key: string, name: string, value: string) {
    const shown = revealed === key;
    return (
      <div className="private-value">
        <button type="button" aria-expanded={shown} aria-label={`${shown ? t("Hide") : t("Show")} ${name}`}
          onClick={() => setRevealed(shown ? null : key)}>
          {shown ? t("Hide") : t("Show")}
        </button>
        <span className="mono">{shown ? value || t("(empty)") : "••••••••"}</span>
      </div>
    );
  }

  useEffect(() => {
    let latest = 0;
    const load = () => {
      const request = ++latest;
      return api.inspectContainer(distro, id).then(
        (i) => request === latest && (setInfo(i), setError(null)),
        (e) => {
          if (request !== latest) return;
          setRevealed(null);
          setError(api.errorText(e));
        },
      );
    };
    load();
    // Its state changes when it starts, stops or is renamed.
    const off = api.onDockerEvent((e) => e.type === "container" && e.id === id && load());
    return () => {
      latest++;
      off();
    };
  }, [distro, id, rowState, retry]);

  if (error) return (
    <div className="inspect" role="region" aria-label={t("Inspect")} tabIndex={0}>
      <div className="read-error" role="alert">
        <span>{displayError(error, zh)}</span>
        <button className="btn small" onClick={() => {
          setInfo(null);
          setError(null);
          setRetry((n) => n + 1);
        }}>{t("Retry inspect")}</button>
      </div>
    </div>
  );
  if (!info) return <div className="inspect muted">{t("Loading…")}</div>;

  const state = info.State ?? {};
  const config = info.Config ?? {};
  const ports = Object.entries<{ HostIp: string; HostPort: string }[] | null>(info.NetworkSettings?.Ports ?? {});
  const networks = Object.entries<{ IPAddress?: string }>(info.NetworkSettings?.Networks ?? {});
  const mounts: { Type: string; Name?: string; Source: string; Destination: string; RW: boolean }[] = info.Mounts ?? [];
  const env: string[] = config.Env ?? [];
  const labels = Object.entries<string>(config.Labels ?? {});
  const command = [info.Path, ...(info.Args ?? [])].filter(Boolean).join(" ");
  const status = [displayState(state.Status ?? "", zh), state.Health?.Status && `(${displayState(state.Health.Status, zh)})`].filter(Boolean).join(" ");

  return (
    <div className="inspect" role="region" aria-label={t("Inspect")} tabIndex={0}>
      <Section title={t("Container")}>
        <Field name={t("Name")}>{String(info.Name ?? "").replace(/^\//, "")}</Field>
        <Field name="ID">
          <span className="mono">{String(info.Id ?? "").slice(0, 12)}</span>
        </Field>
        <Field name={t("Image")}>{config.Image}</Field>
        <Field name={t("Command")}>
          {privateValue("command", t("Command"), command)}
        </Field>
        <Field name={t("Working dir")}>{config.WorkingDir}</Field>
        <Field name={t("Status")}>{status}</Field>
        <Field name={t("Created")}>{when(info.Created, zh, locale)}</Field>
        <Field name={t("Started")}>{when(state.StartedAt, zh, locale)}</Field>
        {!state.Running && <Field name={t("Finished")}>{when(state.FinishedAt, zh, locale)}</Field>}
        {!state.Running && <Field name={t("Exit code")}>{String(state.ExitCode ?? "")}</Field>}
        <Field name={t("Restart policy")}>{info.HostConfig?.RestartPolicy?.Name || (zh ? "无" : "no")}</Field>
      </Section>

      <Section title={t("Ports")} empty={t("No ports")}>
        {ports.map(([port, hosts]) => (
          <Field key={port} name={port}>
            {hosts?.length ? hosts.map((h) => `${h.HostIp || "0.0.0.0"}:${h.HostPort}`).join(", ") : t("not published")}
          </Field>
        ))}
      </Section>

      <Section title={t("Mounts")} empty={t("No mounts")}>
        {mounts.map((m) => (
          <Field key={m.Destination} name={m.Destination}>
            <span className="mono">{m.Type === "volume" ? (m.Name ?? m.Source) : m.Source}</span>
            <span className="muted">
              {" "}
              {m.Type}
              {m.RW ? "" : t(", read-only")}
            </span>
          </Field>
        ))}
      </Section>

      <Section title={t("Networks")} empty={t("No networks")}>
        {networks.map(([name, n]) => (
          <Field key={name} name={name}>
            {n.IPAddress || t("no address")}
          </Field>
        ))}
      </Section>

      <Section title={t("Environment")} empty={t("No variables")}>
        {env.map((line, i) => {
          const at = line.indexOf("=");
          const name = at < 0 ? line : line.slice(0, at);
          return (
            <Field key={`${i}:${name}`} name={name}>
              {privateValue(`env:${i}:${name}`, name, at < 0 ? "" : line.slice(at + 1))}
            </Field>
          );
        })}
      </Section>

      <Section title={t("Labels")} empty={t("No labels")}>
        {labels.map(([name, value]) => (
          <Field key={name} name={name}>
            {privateValue(`label:${name}`, name, value)}
          </Field>
        ))}
      </Section>

      <div className="private-value">
        <button type="button" aria-expanded={revealed === "raw"}
          onClick={() => setRevealed(revealed === "raw" ? null : "raw")}>
          {revealed === "raw" ? t("Hide") : t("Show")}{zh ? "原始 JSON" : " raw JSON"}
        </button>
        <span className="muted">{t("May contain secrets")}</span>
        {revealed === "raw" && <pre>{JSON.stringify(info, null, 2)}</pre>}
      </div>
    </div>
  );
}
