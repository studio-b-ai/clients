#!/usr/bin/env python3
"""preToolUse guard for the public clients package.

Blocks two things:

1. Edits that add a direct Acumatica REST login, a new SessionPool, a SOAP
   login, or OData Basic-Auth. Existing occurrences may stay (the count must
   not rise). Tests, docs, and .cursor policy files may name the strings.
   This package owns the current call sites under src/acumatica/. The guard
   stops a second one. It does not block editing the existing lines.
2. MCP tool calls that write to Acumatica, Shopify, Railway, or HubSpot.
   Acumatica MCP tools are allow-listed to the current read-only names.

No bypass marker. Fail-closed via hooks.json.
"""
import json
import os
import re
import sys

BAD = [
    (re.compile(r"/entity/auth/login"), "a direct Acumatica REST login"),
    (re.compile(r"new\s+SessionPool\s*\("), "an independent Acumatica session pool"),
    (re.compile(r"<Login xmlns=\"http://www\.acumatica\.com/typed/\""), "a direct Acumatica SOAP login"),
    (re.compile(r"\bbuildLoginXml\s*\("), "a direct Acumatica SOAP login"),
    (re.compile(r"/odata/[\s\S]{0,400}Basic", re.I), "direct OData Basic-Auth"),
]

# Read-only Acumatica MCP tools. Anything else under that prefix is denied.
ACU_READ = re.compile(
    r"^MCP:acumatica_(get_|list_|describe_|explain_|run_inquiry$)",
    re.I,
)

MCP_WRITE = re.compile(
    r"^MCP:(?:"
    r"graphql_mutation|set-inventory|create-discount|create_store|create-collection|update-collection|"
    r"bulk-update-product-status|theme_publish|theme_commit|add-to-collection|"
    r"upload_file|stage_file_upload|finalize_file_upload|"
    r"import-collective-product|import-mock-shop-catalog|"
    r"publish-digital-product|create-digital-product|create-digital-product-from-link|"
    r"upload-digital-product-file|upload-digital-product-media|"
    r"attach-digital-file|attach-digital-product-media|"
    r"finalize-digital-file-attachment|finalize-digital-product-media|"
    r"manage_crm_objects|import_contacts|manage_custom_object_types|manage_custom_pipelines|"
    r"manage_custom_properties|manage_marketing_email|manage_landing_page|manage_campaign_objects|"
    r"manage_onboarding|manage_segment|manage_social_posts|manage_aeo_prompts|manage_aeo_recommendations|"
    r"set-variables|create-deployment|create-service|update-service|rename-service|delete-service|"
    r"create-project|redeploy|restart-service|accept-deploy|set-feature-flag|delete-feature-flag|"
    r"create-volume|update-volume|delete-volume|create-bucket|update-bucket|delete-bucket|"
    r"reset-bucket-credentials|generate-domain|update-domain|delete-domain|"
    r"create-webhook|update-webhook|delete-webhook|create-monitor|update-monitor|delete-monitor|"
    r"create-tcp-proxy|delete-tcp-proxy|connect-service-source|discard-staged-changes|"
    r"set-service-tracing|create-function|update-function-source-code|acumatica_clear_cache"
    r")$",
    re.I,
)

LIVE_HOST = re.compile(
    r"(acumatica\.com|myshopify\.com|shopify\.com|hubapi\.com|hubspot\.com|backboard\.railway\.app|railway\.internal)",
    re.I,
)
WRITE_VERB = re.compile(r"\b(POST|PUT|PATCH|DELETE)\b")


def emit(permission: str, why: str | None = None) -> None:
    if permission == "allow":
        print(json.dumps({"permission": "allow"}))
        return
    print(json.dumps({
        "permission": "deny",
        "user_message": f"Blocked: {why}.",
        "agent_message": (
            f"Blocked: {why}. The Acumatica login, session pool, SOAP login, and "
            "OData Basic-Auth already live under src/acumatica/. Do not add another "
            "call site, and do not call a live write tool. Ask a person if a new path "
            "is actually required."
        ),
    }))


def allowed_path(path: str) -> bool:
    norm = path.replace("\\", "/")
    if norm.endswith((".md", ".mdc")):
        return True
    markers = ("/__tests__/", ".test.ts", "/tests/", "/docs/", "/.cursor/")
    if any(marker in f"/{norm}" for marker in markers):
        return True
    return norm.startswith(("tests/", "docs/", ".cursor/"))


def read_existing(path: str, cwd: str) -> str:
    candidates = []
    if path:
        candidates.append(path)
        if cwd and not os.path.isabs(path):
            candidates.append(os.path.join(cwd, path))
    for candidate in candidates:
        try:
            if os.path.isfile(candidate):
                with open(candidate, "r", errors="replace") as handle:
                    return handle.read()
        except OSError:
            continue
    return ""


def added(pattern: re.Pattern[str], old: str, new: str) -> bool:
    return len(pattern.findall(new)) > len(pattern.findall(old))


def edit_paths(tool_input: dict) -> str:
    for key in ("path", "file_path", "target_file", "filePath"):
        value = tool_input.get(key)
        if isinstance(value, str) and value:
            return value
    return ""


def old_and_new(tool_input: dict, path: str, cwd: str) -> tuple[str, str]:
    if any(key in tool_input for key in ("old_string", "old_str")):
        old = tool_input.get("old_string") or tool_input.get("old_str") or ""
        new = tool_input.get("new_string") or tool_input.get("new_str") or ""
        return str(old), str(new)
    for key in ("contents", "content"):
        if key in tool_input and isinstance(tool_input[key], str):
            return read_existing(path, cwd), tool_input[key]
    return "", json.dumps(tool_input)


def mcp_write_reason(tool_name: str, blob: str) -> str | None:
    if re.match(r"^MCP:acumatica_", tool_name, re.I):
        if not ACU_READ.match(tool_name):
            return "an Acumatica MCP call that is not a read"
    if MCP_WRITE.match(tool_name):
        return f"live write tool {tool_name}"
    if LIVE_HOST.search(blob) and WRITE_VERB.search(blob):
        return "an MCP payload that writes to a live system"
    return None


def main() -> None:
    try:
        payload = json.load(sys.stdin)
    except Exception:
        emit("deny", "the guard could not read the tool call")
        return

    tool_name = str(payload.get("tool_name") or "")
    tool_input = payload.get("tool_input") or {}
    if not isinstance(tool_input, dict):
        tool_input = {}
    blob = json.dumps(tool_input)

    if tool_name.startswith("MCP:"):
        why = mcp_write_reason(tool_name, blob)
        emit("deny", why) if why else emit("allow")
        return

    path = edit_paths(tool_input)
    if allowed_path(path):
        emit("allow")
        return

    cwd = str(payload.get("cwd") or "")
    old, new = old_and_new(tool_input, path, cwd)
    for pattern, why in BAD:
        if added(pattern, old, new):
            emit("deny", f"this edit adds {why}")
            return
    emit("allow")


if __name__ == "__main__":
    main()
