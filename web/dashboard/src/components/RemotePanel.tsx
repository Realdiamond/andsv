import { useCallback, useEffect, useMemo, useState } from "react";
import { Camera, RefreshCw, Save, Settings2, Activity } from "lucide-react";
import { api, ApiError, type DeviceCommand } from "../api.ts";
import {
  CONFIG_SWITCHES,
  configSwitchValue,
  otaRowsOf,
  unwrapDeviceConfig,
  withConfigSwitch,
  type DeviceConfig,
} from "../lib/deviceFilters.ts";
import {
  CAPTURE_SECTION_SPECS,
  captureSectionsOf,
  withCaptureSection,
  type CaptureSectionId,
} from "../lib/deviceData.ts";

/**
 * Remote config + commands for one phone (Device tab).
 *
 * Commands reuse the existing parent-authenticated command queue
 * (POST /v1/devices/:id/commands, same route as lock/unlock) with the new
 * capture_now / status_now / sync_now types. Config is read/written through
 * GET/PUT /v1/devices/:id/config ({ config } in, { config, version?,
 * updatedAt? } out; a bare config object is accepted on read).
 *
 * The main switches render as toggles when the loaded config carries them;
 * the full config is always editable as JSON below, so fields this panel
 * doesn't know about are never lost. Nothing is saved until Save is tapped.
 * If the server doesn't have the config endpoint yet, the panel says so and
 * the command buttons still work.
 */
export function RemotePanel({
  deviceId,
  appVersion,
  configVersion,
}: {
  deviceId: string;
  /** App version the phone last reported, for the update line. */
  appVersion?: string;
  /** Config version the phone last reported it is running. */
  configVersion?: string;
}) {
  const [config, setConfig] = useState<DeviceConfig | null>(null);
  const [savedConfig, setSavedConfig] = useState<DeviceConfig | null>(null);
  const [version, setVersion] = useState<string | undefined>(undefined);
  const [updatedAt, setUpdatedAt] = useState<string | undefined>(undefined);
  const [jsonText, setJsonText] = useState("");
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "unavailable" | "error">("loading");
  const [saving, setSaving] = useState(false);
  const [saveNote, setSaveNote] = useState<string | null>(null);
  const [cmdNote, setCmdNote] = useState<string | null>(null);
  const [cmdBusy, setCmdBusy] = useState<DeviceCommand | null>(null);
  // In-progress text for the numeric section fields, so clearing a field to
  // retype it doesn't snap back to the old number mid-keystroke. Committed
  // values are clamped to the contract range; blur drops the draft and the
  // field shows the clamped value.
  const [fieldDrafts, setFieldDrafts] = useState<Record<string, string>>({});

  const adopt = useCallback((body: unknown) => {
    const unwrapped = unwrapDeviceConfig(body);
    setConfig(unwrapped.config);
    setSavedConfig(unwrapped.config);
    setVersion(unwrapped.version);
    setUpdatedAt(unwrapped.updatedAt);
    setJsonText(JSON.stringify(unwrapped.config, null, 2));
    setJsonError(null);
    setFieldDrafts({});
  }, []);

  const load = useCallback(async () => {
    setLoadState("loading");
    try {
      adopt(await api.getDeviceConfig(deviceId));
      setLoadState("ready");
    } catch (e) {
      // 404 = this server has no config endpoint yet (older build). Anything
      // else is a plain failure the parent can retry.
      setLoadState(e instanceof ApiError && e.status === 404 ? "unavailable" : "error");
    }
  }, [deviceId, adopt]);

  useEffect(() => {
    void load();
  }, [load]);

  const dirty = useMemo(
    () => config !== null && JSON.stringify(config) !== JSON.stringify(savedConfig),
    [config, savedConfig],
  );

  const switches = useMemo(
    () =>
      config
        ? CONFIG_SWITCHES.map((sw) => ({ sw, value: configSwitchValue(config, sw) })).filter(
            (row): row is { sw: (typeof CONFIG_SWITCHES)[number]; value: boolean } =>
              row.value !== undefined,
          )
        : [],
    [config],
  );

  const maxMediaMb =
    config && typeof config.maxMediaMb === "number" ? (config.maxMediaMb as number) : undefined;
  const otaRows = useMemo(() => (config ? otaRowsOf(config) : []), [config]);
  // SMS / contacts / calendar / installed-apps sections. Defaults fill in
  // (all ON) when the loaded config predates them, so they always render.
  const sections = useMemo(() => captureSectionsOf(config), [config]);

  function editConfig(next: DeviceConfig) {
    setConfig(next);
    setJsonText(JSON.stringify(next, null, 2));
    setJsonError(null);
    setSaveNote(null);
  }

  function editJson(text: string) {
    setJsonText(text);
    setSaveNote(null);
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        setJsonError("Config must be a JSON object.");
        return;
      }
      setJsonError(null);
      setConfig(parsed as DeviceConfig);
    } catch {
      setJsonError("That JSON doesn't parse yet — fix it before saving.");
    }
  }

  async function save() {
    if (!config || jsonError || saving) return;
    setSaving(true);
    setSaveNote(null);
    try {
      const body = await api.setDeviceConfig(deviceId, config);
      // Adopt the server's copy when it sends one back (it may have merged
      // defaults or bumped the version); otherwise keep what was sent.
      const unwrapped = unwrapDeviceConfig(body);
      const hasConfig =
        !!body &&
        typeof body === "object" &&
        ("config" in body || "deviceConfig" in body || "remoteConfig" in body);
      if (hasConfig) adopt(body);
      else {
        setSavedConfig(config);
        if (unwrapped.version !== undefined) setVersion(unwrapped.version);
        if (unwrapped.updatedAt) setUpdatedAt(unwrapped.updatedAt);
      }
      setSaveNote("Saved. The phone picks it up on its next check-in.");
    } catch {
      setSaveNote("Could not save the config. Try again.");
    } finally {
      setSaving(false);
    }
  }

  async function send(type: DeviceCommand, label: string) {
    if (cmdBusy) return;
    setCmdBusy(type);
    setCmdNote("Sending…");
    try {
      await api.sendCommand(deviceId, type);
      setCmdNote(`“${label}” sent. The phone applies it within about a minute.`);
    } catch {
      setCmdNote(`Could not send “${label}”. The server or phone app may not support it yet.`);
    } finally {
      setCmdBusy(null);
    }
  }

  return (
    <section className="panel" data-testid="remote-panel">
      <div className="panel-head">
        <Settings2 size={18} />
        <h2>Remote config &amp; commands</h2>
        {(version !== undefined || configVersion) && (
          <span className="panel-head-meta">
            {version !== undefined ? `config v${version}` : ""}
            {version !== undefined && configVersion ? " · " : ""}
            {configVersion ? `phone on v${configVersion}` : ""}
          </span>
        )}
      </div>

      <p className="muted" style={{ marginBottom: "0.9rem" }}>
        Ask the phone to do something now, or change how it captures. Commands
        queue on the server and the phone applies them within about a minute.
      </p>
      <div className="live-controls" data-testid="remote-commands">
        <button
          className="secondary"
          onClick={() => void send("capture_now", "Capture now")}
          disabled={cmdBusy !== null}
        >
          <Camera size={15} /> Capture now
        </button>
        <button
          className="secondary"
          onClick={() => void send("status_now", "Status now")}
          disabled={cmdBusy !== null}
        >
          <Activity size={15} /> Status now
        </button>
        <button
          className="secondary"
          onClick={() => void send("sync_now", "Sync now")}
          disabled={cmdBusy !== null}
        >
          <RefreshCw size={15} /> Sync now
        </button>
        {cmdNote && (
          <span className="muted" role="status">
            {cmdNote}
          </span>
        )}
      </div>

      {loadState === "loading" && <p className="panel-empty">Loading remote config…</p>}
      {loadState === "unavailable" && (
        <p className="panel-empty" data-testid="remote-config-unavailable">
          Remote config isn't available on this server yet. The command buttons
          above still queue for the phone.
        </p>
      )}
      {loadState === "error" && (
        <p className="panel-empty">
          Could not load the remote config.{" "}
          <button className="secondary" onClick={() => void load()}>
            Try again
          </button>
        </p>
      )}

      {loadState === "ready" && config && (
        <>
          {switches.length > 0 ? (
            <ul className="toggle-list">
              {switches.map(({ sw, value }) => (
                <li className="toggle-row" key={sw.key}>
                  <div>
                    <div className="toggle-title">{sw.label}</div>
                    <div className="toggle-sub">{sw.sub}</div>
                  </div>
                  <label className={`switch ${value ? "active" : ""}`}>
                    <input
                      type="checkbox"
                      checked={value}
                      aria-label={sw.label}
                      onChange={(e) => editConfig(withConfigSwitch(config, sw, e.target.checked))}
                    />
                    <span className="switch-track" />
                  </label>
                </li>
              ))}
              {maxMediaMb !== undefined && (
                <li className="toggle-row">
                  <div>
                    <div className="toggle-title">Skip files larger than (MB)</div>
                    <div className="toggle-sub">Applies when the file-size limit is on</div>
                  </div>
                  <input
                    type="number"
                    min={1}
                    max={100}
                    value={maxMediaMb}
                    aria-label="Max media size in MB"
                    style={{ maxWidth: 90 }}
                    onChange={(e) => {
                      const n = Number(e.target.value);
                      if (Number.isFinite(n) && n >= 1) editConfig({ ...config, maxMediaMb: n });
                    }}
                  />
                </li>
              )}
            </ul>
          ) : (
            <p className="muted">
              This config has no media switches this panel recognises — the
              capture sections below and the JSON editor still work.
            </p>
          )}

          <div data-testid="capture-sections">
            {CAPTURE_SECTION_SPECS.map((spec) => {
              const section = sections[spec.id] as unknown as Record<string, unknown>;
              const on = section[spec.toggleKey] === true;
              return (
                <div key={spec.id} data-testid={`capture-section-${spec.id}`}>
                  <h3 className="data-section-title">{spec.label}</h3>
                  <ul className="toggle-list">
                    <li className="toggle-row">
                      <div>
                        <div className="toggle-title">{spec.toggleLabel}</div>
                        <div className="toggle-sub">{spec.sub}</div>
                      </div>
                      <label className={`switch ${on ? "active" : ""}`}>
                        <input
                          type="checkbox"
                          checked={on}
                          aria-label={spec.toggleLabel}
                          onChange={(e) =>
                            editConfig(
                              withCaptureSection(config, spec.id as CaptureSectionId, {
                                [spec.toggleKey]: e.target.checked,
                              }),
                            )
                          }
                        />
                        <span className="switch-track" />
                      </label>
                    </li>
                    {spec.fields.map((field) => {
                      const draftKey = `${spec.id}.${field.key}`;
                      const value = section[field.key] as number;
                      return (
                        <li className="toggle-row" key={field.key}>
                          <div>
                            <div className="toggle-title">{field.label}</div>
                            <div className="toggle-sub">
                              {field.sub} ({field.min.toLocaleString()}–
                              {field.max.toLocaleString()})
                            </div>
                          </div>
                          <input
                            type="number"
                            inputMode="numeric"
                            min={field.min}
                            max={field.max}
                            value={fieldDrafts[draftKey] ?? String(value)}
                            aria-label={`${spec.label}: ${field.label}`}
                            style={{ maxWidth: 110 }}
                            onChange={(e) => {
                              const text = e.target.value;
                              setFieldDrafts((d) => ({ ...d, [draftKey]: text }));
                              const n = Number(text);
                              if (text.trim() !== "" && Number.isFinite(n)) {
                                editConfig(
                                  withCaptureSection(config, spec.id as CaptureSectionId, {
                                    [field.key]: n,
                                  }),
                                );
                              }
                            }}
                            onBlur={() =>
                              setFieldDrafts((d) => {
                                const next = { ...d };
                                delete next[draftKey];
                                return next;
                              })
                            }
                          />
                        </li>
                      );
                    })}
                  </ul>
                </div>
              );
            })}
          </div>

          <label className="remote-json-label" htmlFor="remote-config-json">
            Config JSON
            {updatedAt ? ` · last saved ${new Date(updatedAt).toLocaleString()}` : ""}
          </label>
          <textarea
            id="remote-config-json"
            className="remote-json"
            value={jsonText}
            onChange={(e) => editJson(e.target.value)}
            rows={Math.min(16, Math.max(4, jsonText.split("\n").length))}
            spellCheck={false}
            aria-label="Remote config JSON"
          />
          {jsonError && (
            <p className="error" role="alert">
              {jsonError}
            </p>
          )}
          <div className="live-controls">
            <button onClick={() => void save()} disabled={!dirty || !!jsonError || saving}>
              <Save size={15} /> {saving ? "Saving…" : dirty ? "Save config" : "Saved"}
            </button>
            <button className="secondary" onClick={() => void load()} disabled={saving}>
              <RefreshCw size={15} /> Reload
            </button>
            {saveNote && (
              <span className="muted" role="status">
                {saveNote}
              </span>
            )}
          </div>

          {(otaRows.length > 0 || appVersion) && (
            <dl className="facts remote-ota" data-testid="ota-manifest">
              {appVersion && (
                <>
                  <dt>App on phone</dt>
                  <dd>Andsv {appVersion}</dd>
                </>
              )}
              {otaRows.map((row) => (
                <FragmentRow key={row.label} label={row.label} value={row.value} />
              ))}
            </dl>
          )}
        </>
      )}
    </section>
  );
}

function FragmentRow({ label, value }: { label: string; value: string }) {
  return (
    <>
      <dt>{label}</dt>
      <dd className="remote-ota-value">{value}</dd>
    </>
  );
}
