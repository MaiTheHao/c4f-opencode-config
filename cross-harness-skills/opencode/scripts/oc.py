#!/usr/bin/env python3
"""Drive local OpenCode agents and sessions from an external agent (Antigravity).

All requests go through the official `opencode api` CLI so service discovery,
authentication and server version compatibility stay owned by OpenCode.
Output is JSON on stdout for every command when --json is passed.
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path
from urllib.parse import urlencode

OPENCODE_BIN = os.environ.get("OPENCODE_BIN") or shutil.which("opencode") or "opencode"


class DriverError(RuntimeError):
    pass


# --------------------------------------------------------------------------- #
# HTTP API via `opencode api`
# --------------------------------------------------------------------------- #

def build_query(params):
    clean = {}
    for key, value in (params or {}).items():
        if value is None or value == "":
            continue
        if isinstance(value, bool):
            value = "true" if value else "false"
        clean[key] = value
    return ("?" + urlencode(clean)) if clean else ""


def api(method, path, data=None):
    cmd = [OPENCODE_BIN, "api", method.lower(), path]
    if data is not None:
        cmd += ["-d", json.dumps(data, ensure_ascii=False)]
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
    except FileNotFoundError as exc:
        raise DriverError(
            f"`{OPENCODE_BIN}` not found. Install OpenCode and make sure it is on PATH."
        ) from exc
    out = proc.stdout.strip()
    err = proc.stderr.strip()
    if proc.returncode != 0:
        detail = out or err or f"exit status {proc.returncode}"
        try:
            parsed = json.loads(out)
            detail = parsed.get("message") or detail
        except Exception:
            pass
        raise DriverError(f"{method.upper()} {path} failed: {detail}")
    if not out:
        return None
    try:
        return json.loads(out)
    except json.JSONDecodeError as exc:
        raise DriverError(f"{method.upper()} {path} returned non-JSON output: {out[:300]}") from exc


def api_data(method, path, data=None):
    payload = api(method, path, data)
    if isinstance(payload, dict) and "data" in payload:
        return payload["data"]
    return payload


# --------------------------------------------------------------------------- #
# Parsing / formatting helpers
# --------------------------------------------------------------------------- #

def parse_model(spec):
    """Parse provider/model#variant into a Model.Ref."""
    if not spec or "/" not in spec:
        raise DriverError(f"model must be provider/model#variant (got {spec!r})")
    head, _, variant = spec.partition("#")
    provider, model_id = head.split("/", 1)
    if not provider or not model_id:
        raise DriverError(f"model must be provider/model#variant (got {spec!r})")
    ref = {"providerID": provider, "id": model_id}
    if variant:
        ref["variant"] = variant
    return ref


def format_model(ref):
    if not ref:
        return "-"
    base = f"{ref.get('providerID')}/{ref.get('id')}"
    if ref.get("variant"):
        base += f"#{ref['variant']}"
    return base


def parse_metadata(items):
    meta = {}
    for item in items or []:
        if "=" not in item:
            raise DriverError(f"metadata must be key=value (got {item!r})")
        key, value = item.split("=", 1)
        meta[key] = value
    return meta


def read_prompt(args, allow_empty=False):
    if getattr(args, "prompt_file", None):
        if args.prompt_file == "-":
            return sys.stdin.read()
        return Path(args.prompt_file).expanduser().read_text(encoding="utf-8")
    parts = getattr(args, "text", None) or []
    if parts:
        return " ".join(parts)
    if allow_empty:
        return ""
    raise DriverError("a prompt is required (positional text or --prompt-file)")


def attachment(uri):
    if uri.startswith(("file://", "data:", "media:")):
        return {"uri": uri}
    path = Path(uri).expanduser().resolve()
    return {"uri": path.as_uri(), "name": path.name}


def iso_ms(ms):
    if not ms:
        return "-"
    return datetime.fromtimestamp(ms / 1000).strftime("%Y-%m-%d %H:%M:%S")


def print_json(obj):
    print(json.dumps(obj, ensure_ascii=False, indent=2))


def fail(message, code=1):
    print(f"error: {message}", file=sys.stderr)
    return code


# --------------------------------------------------------------------------- #
# Core operations
# --------------------------------------------------------------------------- #

def list_models(args):
    raw = api_data("get", "/api/model")
    models = raw if isinstance(raw, list) else (raw or [])
    if args.provider:
        models = [m for m in models if m.get("providerID") == args.provider]
    if args.type:
        models = [m for m in models if m.get("type") == args.type]
    if not args.all:
        models = [m for m in models if m.get("enabled", True)]
    if args.json:
        print_json(models)
        return 0
    for m in models:
        variants = [v.get("id") for v in m.get("variants", []) if v.get("id")]
        line = f"{m.get('providerID')}/{m.get('id')}"
        if variants:
            line += "#" + ",".join(variants)
        default_variant = (m.get("experimental") or {}).get("defaultVariant")
        if default_variant:
            line += f"  (default: {default_variant})"
        status = m.get("status", "active")
        name = m.get("name") or ""
        ctx = ((m.get("limit") or {}).get("context"))
        extra = f"  [{name}; status={status}"
        if ctx:
            extra += f"; context={ctx}"
        extra += "]"
        print(line + extra)
    return 0


def list_agents(args):
    raw = api_data("get", "/api/agent")
    agents = raw if isinstance(raw, list) else (raw or [])
    if not args.all:
        agents = [a for a in agents if not a.get("hidden")]
    if args.json:
        print_json(agents)
        return 0
    for a in agents:
        desc = (a.get("description") or "").replace("\n", " ").strip()
        flags = []
        if a.get("hidden"):
            flags.append("hidden")
        if a.get("model"):
            flags.append("model=" + format_model(a["model"]))
        suffix = ("  (" + ", ".join(flags) + ")") if flags else ""
        print(f"{a.get('id')}  [{a.get('mode')}]  {desc}{suffix}")
    return 0


def _list_payload(path):
    raw = api_data("get", path)
    return raw if isinstance(raw, list) else (raw or [])


def _one_line(text, limit=None):
    value = " ".join((text or "").split())
    if limit and len(value) > limit:
        value = value[: limit - 1].rstrip() + "…"
    return value


def list_commands(args):
    commands = _list_payload("/api/command")
    if args.json:
        print_json(commands)
        return 0
    if not commands:
        print("no commands registered")
    for c in commands:
        print(f"/{c.get('name')}  —  {_one_line(c.get('description'))}")
    return 0


def list_skills(args):
    skills = _list_payload("/api/skill")
    if args.json:
        if args.brief:
            skills = [{k: s.get(k) for k in ("id", "name", "description", "path", "autoinvoke") if k in s} for s in skills]
        print_json(skills)
        return 0
    for s in skills:
        flags = [] if s.get("autoinvoke", True) else ["manual"]
        suffix = ("  (" + ", ".join(flags) + ")") if flags else ""
        print(f"{s.get('id')}  '{s.get('name')}'  {s.get('path')}{suffix}  —  {_one_line(s.get('description'), 160)}")
        if args.full:
            body = (s.get("content") or "").strip()
            if body:
                print(body)
                print()
    return 0


def cmd_skill(args):
    skills = _list_payload("/api/skill")
    match = next(
        (s for s in skills if s.get("id") == args.id or s.get("name") == args.id),
        None,
    )
    if not match:
        raise DriverError(f"skill not found: {args.id}")
    if args.json:
        print_json(match)
    else:
        print(match.get("content") or "")
    return 0


def list_mcp(args):
    servers = _list_payload("/api/mcp")
    if args.json:
        print_json(servers)
        return 0
    if not servers:
        print("no MCP servers configured")
    for s in servers:
        status = s.get("status")
        if isinstance(status, dict):
            status = status.get("status", "unknown")
            if s.get("status", {}).get("error"):
                status += f" ({s['status']['error']})"
        parts = [f"{s.get('name')}  [{status}]"]
        if s.get("title"):
            parts.append(f"title={s['title']}")
        print("  ".join(parts))
    return 0


def build_catalog():
    models = _list_payload("/api/model")
    agents = _list_payload("/api/agent")
    commands = _list_payload("/api/command")
    skills = _list_payload("/api/skill")
    servers = _list_payload("/api/mcp")
    catalog = {
        "location": None,
        "models": [
            {
                "ref": f"{m.get('providerID')}/{m.get('id')}"
                + (
                    "#" + ",".join(v.get("id") for v in m.get("variants", []) if v.get("id"))
                    if any(v.get("id") for v in m.get("variants", []))
                    else ""
                ),
                "providerID": m.get("providerID"),
                "id": m.get("id"),
                "name": m.get("name"),
                "status": m.get("status"),
                "enabled": m.get("enabled", True),
                "variants": [v.get("id") for v in m.get("variants", []) if v.get("id")],
            }
            for m in models
        ],
        "agents": [
            {
                "id": a.get("id"),
                "name": a.get("name"),
                "mode": a.get("mode"),
                "hidden": a.get("hidden", False),
                "description": _one_line(a.get("description")),
                "model": format_model(a.get("model")) if a.get("model") else None,
            }
            for a in agents
        ],
        "commands": [
            {"name": c.get("name"), "description": _one_line(c.get("description"))}
            for c in commands
        ],
        "skills": [
            {
                "id": s.get("id"),
                "name": s.get("name"),
                "description": _one_line(s.get("description")),
                "path": s.get("path"),
                "autoinvoke": s.get("autoinvoke", True),
            }
            for s in skills
        ],
        "mcp": [
            {
                "name": s.get("name"),
                "status": s.get("status", {}).get("status")
                if isinstance(s.get("status"), dict)
                else s.get("status"),
                "title": s.get("title"),
            }
            for s in servers
        ],
    }
    return catalog


def render_catalog_markdown(catalog):
    generated = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    lines = [
        f"## OpenCode catalog snapshot",
        "",
        f"_Generated {generated} by `oc.py catalog --write`. Refresh when OpenCode configuration changes._",
        "",
        "### Commands",
    ]
    if catalog["commands"]:
        for c in catalog["commands"]:
            lines.append(f"- `/{c['name']}` — {_one_line(c.get('description'), 180)}")
    else:
        lines.append("- (none)")
    lines += ["", "### Agents"]
    if catalog["agents"]:
        for a in catalog["agents"]:
            flags = f"{a.get('mode') or 'primary'}" + (", hidden" if a.get("hidden") else "")
            lines.append(f"- `{a['id']}` [{flags}] — {_one_line(a.get('description'), 160)}")
    else:
        lines.append("- (none)")
    lines += ["", "### Skills"]
    if catalog["skills"]:
        for s in catalog["skills"]:
            flags = "" if s.get("autoinvoke", True) else " (manual)"
            lines.append(f"- `{s['id']}`{flags} — {_one_line(s.get('description'), 180)}")
    else:
        lines.append("- (none)")
    lines += ["", "### MCP servers"]
    if catalog["mcp"]:
        for s in catalog["mcp"]:
            title = f" — {s['title']}" if s.get("title") else ""
            lines.append(f"- `{s['name']}` [{s.get('status') or 'unknown'}]{title}")
    else:
        lines.append("- (none configured)")
    lines += ["", "### Models"]
    if catalog["models"]:
        for m in catalog["models"]:
            lines.append(f"- `{m['ref']}` — {m.get('name') or ''}")
    else:
        lines.append("- (none)")
    lines.append("")
    return "\n".join(lines)


CATALOG_START = "<!-- OPENCODE-CATALOG:START -->"
CATALOG_END = "<!-- OPENCODE-CATALOG:END -->"


def write_catalog_files(catalog):
    skill_dir = Path(__file__).resolve().parent.parent
    refs_dir = skill_dir / "references"
    refs_dir.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().isoformat(timespec="seconds")
    payload = {"generatedAt": stamp, **catalog}
    json_path = refs_dir / "opencode-catalog.json"
    md_path = refs_dir / "opencode-catalog.md"
    json_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    markdown = render_catalog_markdown(catalog)
    md_path.write_text("# OpenCode catalog\n\n" + markdown, encoding="utf-8")

    skill_md = skill_dir / "SKILL.md"
    if skill_md.exists():
        text = skill_md.read_text(encoding="utf-8")
        block = f"{CATALOG_START}\n{markdown}\n{CATALOG_END}"
        if CATALOG_START in text and CATALOG_END in text:
            before = text.split(CATALOG_START, 1)[0]
            after = text.split(CATALOG_END, 1)[1]
            text = before + block + after
        else:
            text = text.rstrip() + "\n\n" + block + "\n"
        skill_md.write_text(text, encoding="utf-8")
    return {"json": str(json_path), "markdown": str(md_path), "skill": str(skill_md)}


def cmd_catalog(args):
    catalog = build_catalog()
    if args.write:
        paths = write_catalog_files(catalog)
        catalog = {"written": paths, **catalog}
    if args.json:
        print_json(catalog)
    else:
        print(render_catalog_markdown(catalog))
        if args.write:
            print("written:", catalog["written"])
    return 0


def create_session(args):
    directory = os.path.abspath(os.path.expanduser(args.dir or os.getcwd()))
    if not os.path.isdir(directory):
        raise DriverError(f"directory does not exist: {directory}")
    metadata = {"origin": "antigravity"}
    metadata.update(parse_metadata(args.metadata))
    payload = {
        "title": args.title,
        "agent": args.agent,
        "model": parse_model(args.model) if args.model else None,
        "location": {"directory": directory},
        "metadata": metadata,
    }
    if args.allow_all:
        payload["permissions"] = [{"action": "*", "resource": "*", "effect": "allow"}]
    payload = {k: v for k, v in payload.items() if v is not None}
    return api_data("post", "/api/session", payload)


def cmd_new(args):
    session = create_session(args)
    if args.json:
        print_json(session)
    else:
        print(session["id"])
        print(
            f"agent={session.get('agent', '-')} model={format_model(session.get('model'))} "
            f"dir={(session.get('location') or {}).get('directory', '-')}",
            file=sys.stderr,
        )
    return 0


def send_prompt(session_id, text, files=None, delivery=None, resume=None, message_id=None, skills=None):
    payload = {"text": text}
    if files:
        payload["files"] = [attachment(f) for f in files]
    if skills:
        payload["skills"] = [{"id": s} for s in skills]
    if delivery:
        payload["delivery"] = delivery
    if resume is not None:
        payload["resume"] = resume
    if message_id:
        payload["id"] = message_id
    item = api_data("post", f"/api/session/{session_id}/prompt", payload)
    return item


def send_command(session_id, name, text, files=None, delivery=None):
    """Invoke a registered OpenCode slash command (e.g. swarm, automation)."""
    payload = {"name": name, "text": text or ""}
    if files:
        payload["files"] = [attachment(f) for f in files]
    if delivery:
        payload["delivery"] = delivery
    return api("post", f"/api/session/{session_id}/command", payload)


def permission_policy(args):
    if getattr(args, "approve", False):
        return "once"
    if getattr(args, "approve_always", False):
        return "always"
    if getattr(args, "reject", False):
        return "reject"
    return None


def reply_permission(session_id, request_id, decision):
    api("post", f"/api/session/{session_id}/permission/{request_id}/reply", {"decision": decision})


def summarize_turn(session_id, messages_desc):
    """Summarize the latest turn from a descending message list."""
    idle = next((m for m in messages_desc if m.get("type") == "idle"), None)
    # Restrict assistant text to messages newer than the most recent user message.
    last_user_index = next(
        (i for i, m in enumerate(messages_desc) if m.get("type") == "user"), len(messages_desc)
    )
    recent = messages_desc[:last_user_index]
    text = ""
    for msg in recent:
        if msg.get("type") != "assistant":
            continue
        blocks = [c.get("text", "") for c in msg.get("content", []) if c.get("type") == "text"]
        joined = "\n".join(b for b in blocks if b).strip()
        if joined:
            text = joined
            break
    if not text:
        for msg in messages_desc:
            if msg.get("type") != "assistant":
                continue
            blocks = [c.get("text", "") for c in msg.get("content", []) if c.get("type") == "text"]
            joined = "\n".join(b for b in blocks if b).strip()
            if joined:
                text = joined
                break
    result = {
        "sessionID": session_id,
        "outcome": (idle or {}).get("outcome", "unknown"),
        "text": text,
        "lastMessageID": messages_desc[0].get("id") if messages_desc else None,
    }
    if idle and idle.get("error"):
        result["error"] = idle["error"]
    return result


def wait_many(entries, timeout=None, interval=1.0, policy=None, verbose=False):
    """Poll several sessions until they are idle (or timeout).

    entries: [{"id": sessionID, "since": optional epoch ms, "label": optional}]
    """
    pending = {e["id"]: dict(e) for e in entries}
    results = {}
    start = time.time()
    deadline = start + timeout if timeout and timeout > 0 else None

    while pending:
        if deadline is not None and time.time() >= deadline:
            break

        try:
            active = set((api_data("get", "/api/session/active") or {}).keys())
            permission_requests = api_data("get", "/api/permission/request") or []
        except DriverError as exc:
            for sid, entry in pending.items():
                results[sid] = {
                    "sessionID": sid,
                    "label": entry.get("label"),
                    "outcome": "error",
                    "text": "",
                    "error": str(exc),
                }
            pending.clear()
            break

        if policy:
            for req in permission_requests:
                sid = req.get("sessionID")
                if sid in pending:
                    try:
                        reply_permission(sid, req["id"], policy)
                        if verbose:
                            print(
                                f"[permission] {sid} {req.get('action')} -> {policy}",
                                file=sys.stderr,
                            )
                    except DriverError:
                        pass

        for sid in list(pending):
            entry = pending[sid]
            if sid in active:
                continue
            try:
                inbox = api_data("get", f"/api/session/{sid}/inbox") or []
                if inbox:
                    continue
                messages = (
                    api_data("get", f"/api/session/{sid}/message?order=desc&limit=50") or []
                )
            except DriverError as exc:
                results[sid] = {
                    "sessionID": sid,
                    "label": entry.get("label"),
                    "outcome": "error",
                    "text": "",
                    "error": str(exc),
                }
                del pending[sid]
                continue

            if not messages:
                continue
            last = messages[0]
            if last.get("type") != "idle":
                continue
            if entry.get("since") and last.get("time", {}).get("created", 0) < entry["since"]:
                continue

            # Re-check active/inbox once to avoid concluding during a handoff gap.
            try:
                still_active = set((api_data("get", "/api/session/active") or {}).keys())
                still_inbox = api_data("get", f"/api/session/{sid}/inbox") or []
            except DriverError:
                still_active, still_inbox = set(), []
            if sid in still_active or still_inbox:
                continue

            result = summarize_turn(sid, messages)
            if entry.get("label"):
                result["label"] = entry["label"]
            result["elapsedMs"] = int((time.time() - start) * 1000)
            results[sid] = result
            if verbose:
                print(f"[done] {sid} outcome={result['outcome']}", file=sys.stderr)
            del pending[sid]

        if pending:
            time.sleep(interval)

    if pending:
        pending_permissions = []
        try:
            for req in api_data("get", "/api/permission/request") or []:
                if req.get("sessionID") in pending:
                    pending_permissions.append(req)
        except DriverError:
            pass
        for sid, entry in pending.items():
            results[sid] = {
                "sessionID": sid,
                "label": entry.get("label"),
                "outcome": "timeout",
                "text": "",
                "elapsedMs": int((time.time() - start) * 1000),
                "pendingPermissions": pending_permissions,
                "hint": f"Session still running. Inspect with `oc.py status {sid}` or wait again with `oc.py wait {sid}`.",
            }
    results.pop("__error__", None)
    return results


def cmd_send(args):
    session_id = args.session
    text = read_prompt(args)
    item = send_prompt(
        session_id,
        text,
        files=args.file,
        delivery=args.delivery,
        resume=False if args.no_resume else None,
        skills=args.skill,
    )
    since = (item or {}).get("time", {}).get("created")
    if not args.wait:
        if args.json:
            print_json({"sessionID": session_id, "item": item})
        else:
            print(f"sent {session_id} message={((item or {}).get('id'))}")
        return 0

    results = wait_many(
        [{"id": session_id, "since": since}],
        timeout=args.timeout,
        interval=args.interval,
        policy=permission_policy(args),
        verbose=args.verbose,
    )
    result = results.get(session_id) or {"sessionID": session_id, "outcome": "error", "text": ""}
    result["messageID"] = (item or {}).get("id")
    if args.json:
        print_json(result)
    else:
        print(f"session={session_id} outcome={result.get('outcome')}")
        if result.get("error"):
            print(f"error: {result['error']}", file=sys.stderr)
        if result.get("text"):
            print(result["text"])
    return 0 if result.get("outcome") == "succeeded" else 2


def cmd_run(args):
    session = create_session(args)
    sid = session["id"]
    text = read_prompt(args)
    item = send_prompt(sid, text, files=args.file, delivery=args.delivery, skills=args.skill)
    since = (item or {}).get("time", {}).get("created")
    results = wait_many(
        [{"id": sid, "since": since}],
        timeout=args.timeout,
        interval=args.interval,
        policy=permission_policy(args),
        verbose=args.verbose,
    )
    result = results.get(sid) or {"sessionID": sid, "outcome": "error", "text": ""}
    result["sessionID"] = sid
    result["messageID"] = (item or {}).get("id")
    result["model"] = format_model(session.get("model"))
    result["agent"] = session.get("agent")
    result["directory"] = (session.get("location") or {}).get("directory")
    if args.json:
        print_json(result)
    else:
        print(f"session={sid} agent={result.get('agent')} model={result.get('model')} outcome={result.get('outcome')}")
        if result.get("error"):
            print(f"error: {result['error']}", file=sys.stderr)
        if result.get("text"):
            print(result["text"])
    return 0 if result.get("outcome") == "succeeded" else 2


def cmd_command(args):
    session_id = args.session
    text = read_prompt(args, allow_empty=True)
    baseline = api_data("get", f"/api/session/{session_id}/message?order=desc&limit=1") or []
    last_created = ((baseline[0].get("time") or {}).get("created", 0)) if baseline else 0
    since = max(int(time.time() * 1000), last_created + 1)
    send_command(session_id, args.name, text, files=args.file, delivery=args.delivery)
    if not args.wait:
        if args.json:
            print_json({"sessionID": session_id, "command": args.name, "sent": True})
        else:
            print(f"command {args.name} sent to {session_id}")
        return 0
    results = wait_many(
        [{"id": session_id, "since": since}],
        timeout=args.timeout,
        interval=args.interval,
        policy=permission_policy(args),
        verbose=args.verbose,
    )
    result = results.get(session_id) or {"sessionID": session_id, "outcome": "error", "text": ""}
    result["command"] = args.name
    if args.json:
        print_json(result)
    else:
        print(f"session={session_id} command={args.name} outcome={result.get('outcome')}")
        if result.get("error"):
            print(f"error: {result['error']}", file=sys.stderr)
        if result.get("text"):
            print(result["text"])
    return 0 if result.get("outcome") == "succeeded" else 2


def cmd_wait(args):
    entries = [{"id": sid} for sid in args.session]
    results = wait_many(
        entries,
        timeout=args.timeout,
        interval=args.interval,
        policy=permission_policy(args),
        verbose=args.verbose,
    )
    ordered = [results.get(sid, {"sessionID": sid, "outcome": "error", "text": ""}) for sid in args.session]
    if args.json:
        print_json(ordered if len(ordered) > 1 else ordered[0])
    else:
        for r in ordered:
            print(f"session={r.get('sessionID')} outcome={r.get('outcome')}")
            if r.get("error"):
                print(f"error: {r['error']}", file=sys.stderr)
            if r.get("text"):
                print(r["text"])
            if r.get("pendingPermissions"):
                print(f"pending_permissions={len(r['pendingPermissions'])}", file=sys.stderr)
    return 0 if all(r.get("outcome") == "succeeded" for r in ordered) else 2


def cmd_status(args):
    output = []
    for sid in args.session:
        entry = {"sessionID": sid}
        try:
            info = api_data("get", f"/api/session/{sid}")
            entry["session"] = info
            active = api_data("get", "/api/session/active") or {}
            entry["active"] = sid in active
            perms = api_data("get", "/api/permission/request") or []
            entry["pendingPermissions"] = [p for p in perms if p.get("sessionID") == sid]
            messages = api_data("get", f"/api/session/{sid}/message?order=desc&limit=10") or []
            if messages:
                entry["lastMessageType"] = messages[0].get("type")
                entry["lastOutcome"] = next(
                    (m.get("outcome") for m in messages if m.get("type") == "idle"), None
                )
            entry["result"] = summarize_turn(sid, messages) if messages else None
        except DriverError as exc:
            entry["error"] = str(exc)
        output.append(entry)
        if not args.json:
            if entry.get("error"):
                print(f"{sid}: error: {entry['error']}")
                continue
            info = entry.get("session") or {}
            print(f"{sid}  title={info.get('title', '-')}")
            print(
                f"  agent={info.get('agent', '-')} model={format_model(info.get('model'))} "
                f"outcome={info.get('outcome', '-')} active={entry.get('active')} "
                f"dir={(info.get('location') or {}).get('directory', '-')}"
            )
            pending = entry.get("pendingPermissions") or []
            if pending:
                print(f"  pendingPermissions={len(pending)}")
            res = entry.get("result") or {}
            if res.get("text"):
                print("  lastText:")
                for line in res["text"].splitlines():
                    print(f"    {line}")
    if args.json:
        print_json(output if len(output) > 1 else output[0])
    return 0


def cmd_messages(args):
    sid = args.session
    query = build_query({"order": "asc", "limit": 100})
    messages = api_data("get", f"/api/session/{sid}/message{query}") or []
    # Long sessions: ask from the newest side if more than one page is needed.
    cursor = None
    if len(messages) >= 100 and args.last:
        collected = []
        while True:
            q = {"order": "desc", "limit": 100}
            if cursor:
                q["cursor"] = cursor
            resp = api("get", f"/api/session/{sid}/message{build_query(q)}") or {}
            batch = resp.get("data") or []
            collected.extend(batch)
            if len(collected) >= args.last:
                break
            cursor = (resp.get("cursor") or {}).get("next")
            if not cursor or not batch:
                break
        messages = list(reversed(collected))
    if args.type != "all":
        messages = [m for m in messages if m.get("type") == args.type]
    if args.last:
        messages = messages[-args.last :]
    if args.json:
        print_json(messages)
        return 0
    for m in messages:
        mtype = m.get("type")
        if mtype == "assistant":
            texts = [c.get("text", "") for c in m.get("content", []) if c.get("type") == "text"]
            tools = [c.get("name") for c in m.get("content", []) if c.get("type") == "tool"]
            if texts:
                print("[assistant] " + "\n".join(t for t in texts if t).strip())
            if tools:
                print("[tools] " + ", ".join(t for t in tools if t))
        elif mtype == "user":
            print("[user] " + (m.get("text") or ""))
        elif mtype == "idle":
            print(f"[idle] outcome={m.get('outcome')}")
        else:
            print(f"[{mtype}]")
    return 0


def cmd_sessions(args):
    query = build_query(
        {
            "limit": args.limit,
            "order": args.order,
            "search": args.search,
            "directory": os.path.abspath(os.path.expanduser(args.directory))
            if args.directory
            else None,
            "archived": args.archived,
            "parentID": args.parent,
        }
    )
    sessions = api_data("get", f"/api/session{query}") or []
    if args.json:
        print_json(sessions)
        return 0
    for s in sessions:
        outcome = s.get("outcome", "-")
        title = (s.get("title") or "")[:80]
        print(
            f"{s.get('id')}  {outcome:11}  {iso_ms((s.get('time') or {}).get('updated'))}  "
            f"{s.get('agent', '-'):16} {format_model(s.get('model')):42} "
            f"{(s.get('location') or {}).get('directory', '-')}  {title}"
        )
    return 0


def cmd_interrupt(args):
    result = api_data("post", f"/api/session/{args.session}/interrupt")
    if args.json:
        print_json(result)
    else:
        print(json.dumps(result))
    return 0


def cmd_delete(args):
    for sid in args.session:
        api("delete", f"/api/session/{sid}")
        print(f"deleted {sid}")
    return 0


def cmd_set_model(args):
    api("post", f"/api/session/{args.session}/model", {"model": parse_model(args.model)})
    print(f"model updated on {args.session}: {args.model}")
    return 0


def cmd_set_agent(args):
    api("post", f"/api/session/{args.session}/agent", {"agent": args.agent})
    print(f"agent updated on {args.session}: {args.agent}")
    return 0


def cmd_fork(args):
    payload = {}
    if args.before:
        payload["before"] = args.before
    session = api_data("post", f"/api/session/{args.session}/fork", payload)
    if args.json:
        print_json(session)
    else:
        print(session["id"])
    return 0


def cmd_permissions(args):
    sid = args.session
    if args.reply:
        request_id, decision = args.reply
        if decision not in ("once", "always", "reject"):
            raise DriverError("decision must be once, always or reject")
        reply_permission(sid, request_id, decision)
        print(f"replied {decision} to {request_id}")
        return 0
    if sid:
        requests = api_data("get", f"/api/session/{sid}/permission") or []
    else:
        requests = api_data("get", "/api/permission/request") or []
    if args.json:
        print_json(requests)
    else:
        if not requests:
            print("no pending permission requests")
        for req in requests:
            print(
                f"{req.get('sessionID')}  {req.get('id')}  {req.get('action')}  "
                f"resources={req.get('resources')}"
            )
    return 0


def cmd_batch(args):
    jobs = json.loads(Path(args.file).read_text(encoding="utf-8"))
    if not isinstance(jobs, list) or not jobs:
        raise DriverError("batch file must contain a non-empty JSON array")

    prepared = []
    for index, job in enumerate(jobs):
        if not isinstance(job, dict) or not (job.get("text") or job.get("prompt_file")):
            raise DriverError(f"job #{index} needs a non-empty 'text' or 'prompt_file'")
        ns = argparse.Namespace(
            dir=job.get("dir") or job.get("directory") or args.dir,
            title=job.get("title") or f"batch-{index + 1}",
            agent=job.get("agent") or args.agent,
            model=job.get("model") or args.model,
            allow_all=bool(job.get("allow_all", args.allow_all)),
            metadata=[f"{k}={v}" for k, v in (job.get("metadata") or {}).items()],
        )
        session = create_session(ns)
        label = job.get("id") or f"job-{index + 1}"
        text = job.get("text")
        if not text and job.get("prompt_file"):
            text = Path(job["prompt_file"]).expanduser().read_text(encoding="utf-8")
        files = job.get("files") or []
        item = send_prompt(
            session["id"],
            text,
            files=files,
            delivery=job.get("delivery"),
            skills=job.get("skills") or args.skill,
        )
        since = (item or {}).get("time", {}).get("created")
        entry = {
            "id": session["id"],
            "since": since,
            "label": label,
            "approve": args.approve or job.get("approve") is True or job.get("answer") == "once",
            "approve_always": args.approve_always
            or job.get("approve_always") is True
            or job.get("answer") == "always",
            "reject": args.reject or job.get("reject") is True or job.get("answer") == "reject",
        }
        prepared.append((entry, session))

    pending = {e["id"]: e for e, _ in prepared}
    sessions_meta = {s["id"]: s for _, s in prepared}
    results = {}
    start = time.time()
    global_timeout = args.timeout if args.timeout and args.timeout > 0 else None
    while pending:
        if global_timeout is not None and time.time() - start >= global_timeout:
            break
        try:
            active = set((api_data("get", "/api/session/active") or {}).keys())
            perm_requests = api_data("get", "/api/permission/request") or []
        except DriverError as exc:
            print(f"error: {exc}", file=sys.stderr)
            break
        for req in perm_requests:
            sid = req.get("sessionID")
            entry = pending.get(sid)
            if not entry:
                continue
            decision = None
            if entry.get("approve"):
                decision = "once"
            elif entry.get("approve_always"):
                decision = "always"
            elif entry.get("reject"):
                decision = "reject"
            if decision:
                try:
                    reply_permission(sid, req["id"], decision)
                except DriverError:
                    pass
        for sid in list(pending):
            entry = pending[sid]
            if sid in active:
                continue
            try:
                inbox = api_data("get", f"/api/session/{sid}/inbox") or []
                if inbox:
                    continue
                messages = api_data("get", f"/api/session/{sid}/message?order=desc&limit=50") or []
            except DriverError as exc:
                results[sid] = {
                    "sessionID": sid,
                    "label": entry.get("label"),
                    "outcome": "error",
                    "text": "",
                    "error": str(exc),
                }
                del pending[sid]
                continue
            if not messages or messages[0].get("type") != "idle":
                continue
            if entry.get("since") and messages[0].get("time", {}).get("created", 0) < entry["since"]:
                continue
            result = summarize_turn(sid, messages)
            session = sessions_meta[sid]
            result.update(
                {
                    "label": entry.get("label"),
                    "agent": session.get("agent"),
                    "model": format_model(session.get("model")),
                    "title": session.get("title"),
                    "directory": (session.get("location") or {}).get("directory"),
                    "elapsedMs": int((time.time() - start) * 1000),
                }
            )
            results[sid] = result
            del pending[sid]
        if pending:
            time.sleep(args.interval)

    final = []
    for entry, session in prepared:
        sid = entry["id"]
        res = results.get(
            sid,
            {
                "sessionID": sid,
                "label": entry.get("label"),
                "outcome": "timeout" if sid in pending else "error",
                "text": "",
                "hint": f"Inspect with `oc.py status {sid}` or wait with `oc.py wait {sid}`.",
            },
        )
        res.setdefault("label", entry.get("label"))
        res.setdefault("title", session.get("title"))
        res.setdefault("agent", session.get("agent"))
        res.setdefault("model", format_model(session.get("model")))
        final.append(res)

    if args.json:
        print_json(final)
    else:
        for res in final:
            print(
                f"[{res.get('label')}] session={res.get('sessionID')} "
                f"outcome={res.get('outcome')} elapsedMs={res.get('elapsedMs', 0)}"
            )
            if res.get("error"):
                print(f"  error: {res['error']}")
            if res.get("text"):
                for line in res["text"].splitlines():
                    print(f"  {line}")
    return 0 if all(r.get("outcome") == "succeeded" for r in final) else 2


# --------------------------------------------------------------------------- #
# Argument parsing
# --------------------------------------------------------------------------- #

def add_json(parser):
    parser.add_argument("--json", action="store_true", help="print machine-readable JSON")


def add_permission_flags(parser):
    group = parser.add_mutually_exclusive_group()
    group.add_argument(
        "--approve",
        action="store_true",
        help="answer every pending permission request with 'once'",
    )
    group.add_argument(
        "--approve-always",
        action="store_true",
        help="answer every pending permission request with 'always'",
    )
    group.add_argument(
        "--reject",
        action="store_true",
        help="answer every pending permission request with 'reject'",
    )


def add_create_flags(parser, with_prompt=False):
    parser.add_argument("--dir", "--directory", dest="dir", help="working directory for the session (default: cwd)")
    parser.add_argument("--title", help="session title")
    parser.add_argument("--agent", help="agent id from `oc.py agents`")
    parser.add_argument(
        "--model",
        help="model as provider/model#variant from `oc.py models` (variant optional)",
    )
    parser.add_argument(
        "--allow-all",
        action="store_true",
        help="create session with wildcard allow permissions (autonomous edits/commands)",
    )
    parser.add_argument(
        "--metadata",
        action="append",
        help="extra opaque metadata key=value (repeatable)",
    )
    if with_prompt:
        parser.add_argument("text", nargs="*", help="prompt text")
        parser.add_argument("--prompt-file", help="read prompt from a file ('-' for stdin)")
        parser.add_argument("--file", action="append", help="attach a file path (repeatable)")
        parser.add_argument("--skill", action="append", help="attach an OpenCode skill id (repeatable)")
        parser.add_argument("--delivery", choices=["steer", "queue"], help="inbox delivery mode")
        add_permission_flags(parser)
        add_wait_flags(parser)


def add_wait_flags(parser):
    parser.add_argument(
        "--timeout",
        type=float,
        default=600.0,
        help="seconds to wait before returning timeout (0 = no limit; default 600)",
    )
    parser.add_argument(
        "--interval",
        type=float,
        default=1.0,
        help="polling interval in seconds (default 1.0)",
    )
    parser.add_argument("--verbose", action="store_true", help="log progress to stderr")


def build_parser():
    parser = argparse.ArgumentParser(
        prog="oc.py",
        description="List models/agents and drive multiple OpenCode sessions through the official API.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("models", help="list available models, variants and status")
    p.add_argument("--provider", help="filter by provider id")
    p.add_argument("--type", help="filter by model type (e.g. chat)")
    p.add_argument("--all", action="store_true", help="include disabled models")
    add_json(p)
    p.set_defaults(func=list_models)

    p = sub.add_parser("agents", help="list available OpenCode agents")
    p.add_argument("--all", action="store_true", help="include hidden agents")
    add_json(p)
    p.set_defaults(func=list_agents)

    p = sub.add_parser("commands", help="list OpenCode slash commands (GET /api/command)")
    add_json(p)
    p.set_defaults(func=list_commands)

    p = sub.add_parser("skills", help="list OpenCode skills (GET /api/skill)")
    p.add_argument("--brief", action="store_true", help="omit skill body content from --json")
    p.add_argument("--full", action="store_true", help="include skill body in text output")
    add_json(p)
    p.set_defaults(func=list_skills)

    p = sub.add_parser("skill", help="read one OpenCode skill's full content")
    p.add_argument("id", help="skill id or name (e.g. metric)")
    add_json(p)
    p.set_defaults(func=cmd_skill)

    p = sub.add_parser("mcp", aliases=["mcps"], help="list OpenCode MCP servers and status (GET /api/mcp)")
    add_json(p)
    p.set_defaults(func=list_mcp)

    p = sub.add_parser(
        "catalog",
        aliases=["discover", "inventory"],
        help="one-shot discovery port: models + agents + commands + skills + mcp",
    )
    p.add_argument("--write", action="store_true", help="refresh references/opencode-catalog.* and SKILL.md snapshot")
    add_json(p)
    p.set_defaults(func=cmd_catalog)

    p = sub.add_parser("sessions", help="list sessions")
    p.add_argument("--limit", type=int, default=30)
    p.add_argument("--order", choices=["asc", "desc"], default="desc")
    p.add_argument("--search", help="search title/text")
    p.add_argument("--directory", help="filter by working directory")
    p.add_argument("--archived", action="store_true", help="only archived sessions")
    p.add_argument("--parent", help="filter by parent session id")
    add_json(p)
    p.set_defaults(func=cmd_sessions)

    p = sub.add_parser("new", help="create a session and print its id")
    add_create_flags(p)
    add_json(p)
    p.set_defaults(func=cmd_new)

    p = sub.add_parser("send", help="send a message to an existing session")
    p.add_argument("session", help="session id")
    p.add_argument("text", nargs="*", help="prompt text")
    p.add_argument("--prompt-file", help="read prompt from a file ('-' for stdin)")
    p.add_argument("--file", action="append", help="attach a file path (repeatable)")
    p.add_argument("--skill", action="append", help="attach an OpenCode skill id (repeatable)")
    p.add_argument("--delivery", choices=["steer", "queue"], help="inbox delivery mode")
    p.add_argument("--no-resume", action="store_true", help="queue without starting the agent")
    p.add_argument("--wait", action="store_true", help="wait until the turn finishes")
    add_permission_flags(p)
    add_wait_flags(p)
    add_json(p)
    p.set_defaults(func=cmd_send)

    p = sub.add_parser(
        "command",
        help="invoke a slash command via session.command (e.g. swarm task|status|board|close)",
    )
    p.add_argument("session", help="session id")
    p.add_argument("name", help="command name (e.g. swarm)")
    p.add_argument("text", nargs="*", help="command arguments")
    p.add_argument("--prompt-file", help="read command arguments from a file ('-' for stdin)")
    p.add_argument("--file", action="append", help="attach a file path (repeatable)")
    p.add_argument("--delivery", choices=["steer", "queue"], help="inbox delivery mode")
    p.add_argument("--wait", action="store_true", help="wait until the resulting turn finishes")
    add_permission_flags(p)
    add_wait_flags(p)
    add_json(p)
    p.set_defaults(func=cmd_command)

    p = sub.add_parser("run", help="create a session, send one prompt and wait for the reply")
    add_create_flags(p, with_prompt=True)
    add_json(p)
    p.set_defaults(func=cmd_run)

    p = sub.add_parser("wait", help="wait for one or more running sessions to finish")
    p.add_argument("session", nargs="+", help="session id(s)")
    add_permission_flags(p)
    add_wait_flags(p)
    add_json(p)
    p.set_defaults(func=cmd_wait)

    p = sub.add_parser("status", help="show session state, pending permissions and last reply")
    p.add_argument("session", nargs="+", help="session id(s)")
    add_json(p)
    p.set_defaults(func=cmd_status)

    p = sub.add_parser("messages", help="show messages of a session")
    p.add_argument("session", help="session id")
    p.add_argument("--last", type=int, default=20, help="show last N messages (default 20)")
    p.add_argument("--type", choices=["all", "assistant", "user"], default="all")
    add_json(p)
    p.set_defaults(func=cmd_messages)

    p = sub.add_parser("interrupt", help="interrupt a running session")
    p.add_argument("session", help="session id")
    add_json(p)
    p.set_defaults(func=cmd_interrupt)

    p = sub.add_parser("delete", help="delete one or more sessions")
    p.add_argument("session", nargs="+", help="session id(s)")
    p.set_defaults(func=cmd_delete)

    p = sub.add_parser("set-model", help="switch the model/variant of a session")
    p.add_argument("session", help="session id")
    p.add_argument("model", help="provider/model#variant")
    p.set_defaults(func=cmd_set_model)

    p = sub.add_parser("set-agent", help="switch the agent of a session")
    p.add_argument("session", help="session id")
    p.add_argument("agent", help="agent id")
    p.set_defaults(func=cmd_set_agent)

    p = sub.add_parser("fork", help="fork a session")
    p.add_argument("session", help="session id")
    p.add_argument("--before", help="fork before this message id")
    add_json(p)
    p.set_defaults(func=cmd_fork)

    p = sub.add_parser("permissions", help="list or answer pending permission requests")
    p.add_argument("session", nargs="?", help="session id (optional for listing)")
    p.add_argument(
        "--reply",
        nargs=2,
        metavar=("REQUEST_ID", "DECISION"),
        help="reply with once|always|reject",
    )
    add_json(p)
    p.set_defaults(func=cmd_permissions)

    p = sub.add_parser("batch", help="run many sessions in parallel from a jobs JSON file")
    p.add_argument("file", help="JSON array of jobs")
    p.add_argument("--dir", help="default working directory for jobs")
    p.add_argument("--agent", help="default agent")
    p.add_argument("--model", help="default model provider/model#variant")
    p.add_argument("--allow-all", action="store_true", help="default allow-all for jobs")
    p.add_argument("--skill", action="append", help="default OpenCode skill id attachment(s)")
    add_permission_flags(p)
    add_wait_flags(p)
    add_json(p)
    p.set_defaults(func=cmd_batch)

    return parser


def _configure_stdio_utf8():
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            try:
                reconfigure(encoding="utf-8", errors="replace")
            except (OSError, ValueError):
                pass


def main(argv=None):
    _configure_stdio_utf8()
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except DriverError as exc:
        return fail(str(exc))
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main())
