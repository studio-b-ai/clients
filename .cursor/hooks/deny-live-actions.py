#!/usr/bin/env python3
"""beforeShellExecution guard for the public clients package.

Cloud agents may install, typecheck, test, and open pull requests.
They may not deploy, merge, publish, add a human-only or release label,
or send a write to a system this package can call.
Fail-closed via hooks.json. Decision is on stdout JSON. No bypass marker.
"""
import json
import re
import sys

# Public API hosts this package calls. No specific tenant or service host.
LIVE_HOST = re.compile(
    r"("
    r"acumatica\.com|hubapi\.com|hubspot\.com|railway\.app|railway\.internal|"
    r"api\.github\.com|api\.godaddy\.com|api\.ote-godaddy\.com|"
    r"zoom\.us|graph\.microsoft\.com|login\.microsoftonline\.com|"
    r"api\.linkedin\.com|linkedin\.com/oauth|slack\.com"
    r")",
    re.I,
)

FORBIDDEN_LABEL = re.compile(
    r"^(?:box|hold|bugsquasher|bugsquasher-queued|autorelease:\s*pending|autorelease:\s*tagged)$",
    re.I,
)


def deny(why: str) -> None:
    print(json.dumps({
        "permission": "deny",
        "user_message": f"Blocked by the clients guardrail: {why}. A person does this step.",
        "agent_message": (
            f"Blocked: {why}. Do not retry or work around it. "
            "Open or update a pull request and name the command a person needs to run."
        ),
    }))


def allow() -> None:
    print(json.dumps({"permission": "allow"}))


# A real `git push`, including `git -C <dir> push`. Does not match the word
# "push" inside a commit message (`git commit -m "do not push to main"`).
GIT_PUSH = re.compile(
    r"\bgit\s+(?:(?:-C\s+\S+|-c\s+\S+|--no-pager)\s+)*push\b([^;&|\n]*)",
    re.I,
)


def ref_is_protected(token: str) -> bool:
    bare = token.strip("'\"")
    if bare in {
        "main",
        "master",
        "+main",
        "+master",
        "refs/heads/main",
        "refs/heads/master",
        "+refs/heads/main",
        "+refs/heads/master",
    }:
        return True
    return bool(re.search(r":(?:refs/heads/)?(main|master)$", bare))


def git_push_forbidden(cmd: str) -> str | None:
    for match in GIT_PUSH.finditer(cmd):
        args = match.group(1).split()
        for token in args:
            if token in {"-f", "--force"} or token.startswith("--force"):
                return "force-push"
            if ref_is_protected(token):
                return "push to main or master"
    return None


def http_write(cmd: str) -> bool:
    if not LIVE_HOST.search(cmd):
        return False
    if re.search(r"(?:-X|--request|--method)\s+(POST|PUT|PATCH|DELETE)\b", cmd, re.I):
        return True
    if re.search(r"(?:--data(?:-raw|-binary|-urlencode)?|-d|--json|-F|--form)\b", cmd, re.I):
        return True
    if re.search(
        r"\brequests\.(post|put|patch|delete)\b|\baxios\.(post|put|patch|delete)\b|\bhttpx\.(post|put|patch|delete)\b",
        cmd,
        re.I,
    ):
        return True
    return False


def adds_forbidden_label(cmd: str) -> bool:
    if not re.search(r"\bgh\s+pr\s+(edit|create)\b", cmd, re.I):
        return False
    labels: list[str] = []
    for match in re.finditer(
        r"(?:--add-label(?:=|\s+)|(?<!\S)-l\s+)(\"[^\"]+\"|'[^']+'|\S+)",
        cmd,
        re.I,
    ):
        raw = match.group(1).strip("'\"")
        labels.extend(part.strip() for part in raw.split(","))
    return any(FORBIDDEN_LABEL.match(label) for label in labels)


def main() -> None:
    try:
        cmd = json.load(sys.stdin).get("command", "") or ""
    except Exception:
        deny("the guard could not read the command")
        return

    push = git_push_forbidden(cmd)
    if push:
        deny(push)
        return

    if adds_forbidden_label(cmd):
        deny("adding a human-only or release label")
        return

    rules: list[tuple[str, str]] = [
        (r"\bgh\s+pr\s+merge\b", "merging a pull request"),
        (r"\bgh\s+workflow\s+run\b", "dispatching a workflow"),
        (r"\bgh\s+release\s+create\b", "creating a release"),
        (r"\bgh\s+api\b.*(?:-X|--method)\s*(POST|PUT|PATCH|DELETE)\b", "a GitHub API write"),
        (r"\b(?:npm|pnpm|yarn)\s+publish\b", "publishing a package"),
        (r"\bop\s+(read|item|run)\b|\b1password\b", "reading the password vault"),
    ]
    for pattern, why in rules:
        if re.search(pattern, cmd, re.I | re.S):
            deny(why)
            return

    # A commit message may name the login route. Block clients that would call it.
    if re.search(r"/entity/auth/login|/CustomizationApi/", cmd, re.I) and re.search(
        r"\b(curl|wget|httpie|xh|fetch|node|tsx|ts-node|bun|deno|python3?)\b",
        cmd,
        re.I,
    ):
        deny("a direct Acumatica login or customization publish")
        return

    # Command position, so a commit message that says "railway deploy" is not a deploy.
    cli = r"(?:^|\n|&&|\|\||[;&|`])\s*(?:npx\s+)?"
    if re.search(cli + r"railway\b", cmd, re.I) and re.search(r"\blink\b", cmd, re.I) and re.search(
        r"\bproduction\b", cmd, re.I
    ):
        deny("linking Railway to production")
        return
    if re.search(cli + r"railway\b", cmd, re.I) and re.search(
        r"\b(up|redeploy|deploy|restart|down|delete|scale)\b", cmd, re.I
    ):
        deny("a Railway deploy, restart, or delete")
        return
    if re.search(cli + r"railway\b", cmd, re.I) and re.search(r"\bvariables?\b", cmd, re.I) and re.search(
        r"\b(set|delete|--set)\b", cmd, re.I
    ):
        deny("a Railway variable change")
        return
    if re.search(cli + r"hs\b", cmd) and re.search(r"\b(upload|deploy|delete)\b", cmd, re.I):
        deny("a HubSpot CLI upload or delete")
        return
    if http_write(cmd):
        deny("an HTTP write to a live system")
        return

    allow()


if __name__ == "__main__":
    main()
