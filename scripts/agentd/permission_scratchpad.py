"""Fail-closed static check for Claude Code Bash PermissionRequest prompts on scratchpad `rm`.

Claude Code v2.1.329 can fire a built-in `Dangerous rm operation not ruled out` PermissionRequest
even in `bypassPermissions` or `auto` mode when an `rm` invocation shares a Bash call with complex
syntax (such as a multi-line heredoc). Returning `allow` from the PermissionRequest hook approves
the tool call without halting an unattended seat.

This module ONLY allows a Bash PermissionRequest when:
  1. The command contains at least one `rm` invocation,
  2. No shell obfuscation or secondary shell/delete carrier (`eval`, `sh`/`bash`, `xargs`,
     `find -delete/-exec`, dynamic command word, unsafe command substitution) is present, and
  3. EVERY `rm` argument statically resolves to an absolute path (no `..`, no globs, no command
     substitution, no unvalidated variables) strictly INSIDE the seat's scratch temp root
     (`$HOME/.cache/devflow-agent-tmp/...`, validated seat `TMPDIR`, or Claude's `scratchpad_dir`).

Any parse ambiguity or unsupported shell construct fails closed (returns None).
"""
import os
import posixpath
import re

MAX_COMMAND_CHARS = 256 * 1024

_VAR_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_ASSIGN_PREFIX_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)=(.*)$", re.S)
_BRACE_VAR_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)(?::?\?[^}]*)?$")
_CLAUDE_TMP_RE = re.compile(r"^/(?:var/)?tmp/claude-[0-9]+/.+")
_FD_REDIR_RE = re.compile(r"^[0-9]*(?:>>|<<-|<<|<<<|>&|<&|<>|&>>|&>|>|<)$")

_FORBIDDEN_COMMANDS = frozenset({
    "eval", "sh", "bash", "dash", "zsh", "ksh", "ash", "csh", "tcsh", "fish",
    "xargs", "sudo", "su", "doas", "alias", "source", ".", "exec",
})
_HEREDOC_SHELLS = frozenset({
    "sh", "bash", "dash", "zsh", "ksh", "ash", "csh", "tcsh", "fish", "eval", "source", ".",
})
_PREFIX_WRAPPERS = frozenset({"command", "builtin", "nohup", "time", "nice", "ionice"})
_ALLOWED_RM_SHORT_FLAGS = frozenset("rRfvdiI")
_ALLOWED_RM_LONG_FLAGS = frozenset({
    "--recursive", "--force", "--verbose", "--dir", "--one-file-system", "--preserve-root",
    "--interactive", "--interactive=never", "--interactive=once", "--interactive=always",
})
_DANGEROUS_SUBST_RE = re.compile(
    r"(?<![A-Za-z0-9_.-])(?:rm|eval|sh|bash|dash|zsh|ksh|ash|csh|tcsh|fish|find|xargs|unlink|rmdir|sudo|su|doas|exec|source)(?![A-Za-z0-9_.-])"
    r"|/rm(?![A-Za-z0-9_.-])"
)
_OPEN_BRANCH_KEYWORDS = frozenset({"if", "for", "while", "until", "case"})
_CLOSE_BRANCH_KEYWORDS = frozenset({"fi", "done", "esac"})
_CONTROL_OPS = frozenset({";", "&&", "||", "|", "|&", "&", "\n", "(", ")", ";;", ";&", ";;&"})
_UNSET_AND_LOOP_KEYWORDS = frozenset({"unset", "read"})


def _clean_abs_dir(path):
    """Return normalized absolute directory path with no `..` segments, or None."""
    if not isinstance(path, str) or not path or "\0" in path or "\n" in path or "\r" in path:
        return None
    if not path.startswith("/"):
        return None
    if ".." in path.split("/"):
        return None
    norm = posixpath.normpath(path)
    return None if norm == "/" else norm


def _is_strict_subpath(path, root):
    return path != root and path.startswith(root + "/")


def allowed_scratch_roots(home=None, tmpdir=None, scratchpad_dir=None):
    """Return validated scratch root directories whose strict subdirectories may be removed."""
    roots = []
    norm_home = _clean_abs_dir(home or os.path.expanduser("~"))
    if not norm_home:
        return []
    agent_tmp = posixpath.normpath(posixpath.join(norm_home, ".cache", "devflow-agent-tmp"))
    roots.append(agent_tmp)

    home_cache = posixpath.normpath(posixpath.join(norm_home, ".cache"))
    safe_tmp_parents = ("/tmp", "/var/tmp", "/run", home_cache)

    norm_tmp = _clean_abs_dir(tmpdir)
    if norm_tmp and norm_tmp != norm_home and any(_is_strict_subpath(norm_tmp, base) for base in safe_tmp_parents):
        if norm_tmp not in roots:
            roots.append(norm_tmp)

    norm_sp = _clean_abs_dir(scratchpad_dir)
    if norm_sp and norm_sp != norm_home:
        if (
            _is_strict_subpath(norm_sp, agent_tmp)
            or bool(_CLAUDE_TMP_RE.match(norm_sp))
            or (norm_tmp and _is_strict_subpath(norm_sp, norm_tmp))
        ):
            if norm_sp not in roots:
                roots.append(norm_sp)
    return roots


def _contains_dangerous_shell(text):
    """True when text inside a command substitution could invoke rm or a shell/delete wrapper."""
    if not text:
        return False
    if "$(" in text or "`" in text:
        return True
    stripped = text.replace("'", "").replace('"', "").replace("\\", "")
    return bool(_DANGEROUS_SUBST_RE.search(stripped))


def _validate_unquoted_heredoc_body(body):
    """Scan an unquoted heredoc body for backtick or $(...) command substitutions. Fail closed."""
    i, n = 0, len(body)
    while i < n:
        ch = body[i]
        if ch == "\\":
            i += 2
            continue
        if ch == "`":
            j = i + 1
            buf = []
            closed = False
            while j < n:
                if body[j] == "\\" and j + 1 < n:
                    buf.append(body[j + 1])
                    j += 2
                    continue
                if body[j] == "`":
                    closed = True
                    break
                buf.append(body[j])
                j += 1
            if not closed or _contains_dangerous_shell("".join(buf)):
                return False
            i = j + 1
            continue
        if ch == "$" and i + 1 < n and body[i + 1] == "(":
            inner, end = _consume_dollar_paren(body, i)
            if inner is None or _contains_dangerous_shell(inner):
                return False
            i = end
            continue
        i += 1
    return True


def _consume_dollar_paren(text, start):
    """Consume $(...) or $((...)) starting at `start`; return (inner_text, next_index) or (None, -1)."""
    n = len(text)
    if start + 1 >= n or text[start] != "$" or text[start + 1] != "(":
        return None, -1
    if start + 2 < n and text[start + 2] == "(":
        # Arithmetic expansion $((...))
        depth = 2
        i = start + 3
        while i < n and depth > 0:
            if text[i] == "\\" and i + 1 < n:
                i += 2
                continue
            if text[i] == "(":
                depth += 1
            elif text[i] == ")":
                depth -= 1
            i += 1
        return (text[start + 3:i - 2], i) if depth == 0 else (None, -1)
    depth = 1
    i = start + 2
    in_sq = False
    in_dq = False
    while i < n and depth > 0:
        ch = text[i]
        if in_sq:
            if ch == "'":
                in_sq = False
            i += 1
            continue
        if ch == "\\" and i + 1 < n:
            i += 2
            continue
        if in_dq:
            if ch == '"':
                in_dq = False
            i += 1
            continue
        if ch == "'":
            in_sq = True
        elif ch == '"':
            in_dq = True
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        i += 1
    if depth != 0 or in_sq or in_dq:
        return None, -1
    return text[start + 2:i - 1], i


def _unquote_delim(raw):
    """Unquote a heredoc delimiter; return (delim, was_quoted) or (None, False)."""
    if not raw:
        return None, False
    out = []
    quoted = False
    i, n = 0, len(raw)
    while i < n:
        ch = raw[i]
        if ch == "'":
            quoted = True
            j = raw.find("'", i + 1)
            if j < 0:
                return None, False
            out.append(raw[i + 1:j])
            i = j + 1
        elif ch == '"':
            quoted = True
            j = i + 1
            closed = False
            while j < n:
                if raw[j] == "\\" and j + 1 < n:
                    out.append(raw[j + 1])
                    j += 2
                    continue
                if raw[j] == '"':
                    closed = True
                    break
                out.append(raw[j])
                j += 1
            if not closed:
                return None, False
            i = j + 1
        elif ch == "\\" and i + 1 < n:
            quoted = True
            out.append(raw[i + 1])
            i += 2
        else:
            out.append(ch)
            i += 1
    delim = "".join(out)
    return (delim, quoted) if delim else (None, False)


def _heredoc_owner_is_shell(prefix):
    """True if the simple command immediately owning a `<<` redirection invokes a shell or eval."""
    segment = re.split(r"[;\n&|(){}]", prefix)[-1].strip()
    if not segment:
        return False
    parts = segment.split()
    for part in parts:
        if _ASSIGN_PREFIX_RE.match(part):
            continue
        word = part.strip("'\"\\")
        base = posixpath.basename(word)
        if base in _PREFIX_WRAPPERS:
            continue
        return base in _HEREDOC_SHELLS or "$" in word or "`" in word
    return False


def _strip_heredocs(command):
    """Extract and validate heredoc bodies, returning outer shell text or None on failure."""
    lines = command.split("\n")
    out_lines = []
    idx = 0
    in_sq = False
    in_dq = False

    while idx < len(lines):
        line = lines[idx]
        idx += 1
        heredocs = []
        new_chars = []
        i, n = 0, len(line)
        while i < n:
            ch = line[i]
            if in_sq:
                new_chars.append(ch)
                if ch == "'":
                    in_sq = False
                i += 1
                continue
            if ch == "\\" and i + 1 < n:
                new_chars.append(line[i:i + 2])
                i += 2
                continue
            if in_dq:
                new_chars.append(ch)
                if ch == '"':
                    in_dq = False
                i += 1
                continue
            if ch == "'":
                in_sq = True
                new_chars.append(ch)
                i += 1
                continue
            if ch == '"':
                in_dq = True
                new_chars.append(ch)
                i += 1
                continue
            if ch == "#" and (i == 0 or line[i - 1] in " \t;&|()"):
                new_chars.append(line[i:])
                break
            if ch == "<" and i + 1 < n and line[i + 1] == "<":
                if i + 2 < n and line[i + 2] == "<":
                    new_chars.append("<<<")
                    i += 3
                    continue
                strip_tabs = i + 2 < n and line[i + 2] == "-"
                j = i + (3 if strip_tabs else 2)
                while j < n and line[j] in " \t":
                    j += 1
                k = j
                d_sq = False
                d_dq = False
                while k < n:
                    c = line[k]
                    if d_sq:
                        if c == "'":
                            d_sq = False
                        k += 1
                    elif c == "\\" and k + 1 < n:
                        k += 2
                    elif d_dq:
                        if c == '"':
                            d_dq = False
                        k += 1
                    elif c == "'":
                        d_sq = True
                        k += 1
                    elif c == '"':
                        d_dq = True
                        k += 1
                    elif c in " \t;&|()<>":
                        break
                    else:
                        k += 1
                if d_sq or d_dq:
                    return None
                raw_delim = line[j:k]
                delim, quoted = _unquote_delim(raw_delim)
                if not delim:
                    return None
                if _heredoc_owner_is_shell("".join(new_chars)):
                    return None
                heredocs.append((delim, strip_tabs, quoted))
                new_chars.append(" ")
                i = k
                continue
            new_chars.append(ch)
            i += 1
        out_lines.append("".join(new_chars))

        for delim, strip_tabs, quoted in heredocs:
            body_lines = []
            found = False
            while idx < len(lines):
                candidate = lines[idx]
                idx += 1
                check = candidate.lstrip("\t") if strip_tabs else candidate
                if check == delim:
                    found = True
                    break
                body_lines.append(candidate)
            if not found:
                return None
            if not quoted and not _validate_unquoted_heredoc_body("\n".join(body_lines)):
                return None

    if in_sq or in_dq:
        return None
    return "\n".join(out_lines)


def _tokenize_outer(text):
    """Tokenize outer shell code into [('OP'|'WORD', raw, has_cmd_subst)], or None on error."""
    tokens = []
    i, n = 0, len(text)
    while i < n:
        ch = text[i]
        if ch in " \t\r":
            i += 1
            continue
        if ch == "\\" and i + 1 < n and text[i + 1] == "\n":
            i += 2
            continue
        if ch == "#":
            while i < n and text[i] != "\n":
                i += 1
            continue
        if ch == "\n":
            tokens.append(("OP", "\n", False))
            i += 1
            continue
        # Multi-char control / redirection operators
        matched_op = None
        for op in (";;&", "<<<", "&>>", "&&", "||", "|&", ";;", ";&", ">>", "<<", ">&", "<&", "<>", "&>"):
            if text.startswith(op, i):
                matched_op = op
                break
        if matched_op:
            tokens.append(("OP", matched_op, False))
            i += len(matched_op)
            continue
        if ch in ";|&()<>":
            tokens.append(("OP", ch, False))
            i += 1
            continue

        # Read a shell word (keeping quotes/escapes intact for accurate variable/glob resolution)
        start = i
        has_subst = False
        while i < n:
            c = text[i]
            if c in " \t\r\n;|&()<>":
                break
            if c == "\\" and i + 1 < n:
                if text[i + 1] == "\n":
                    i += 2
                    continue
                i += 2
                continue
            if c == "'":
                j = text.find("'", i + 1)
                if j < 0:
                    return None
                i = j + 1
                continue
            if c == '"':
                j = i + 1
                closed = False
                while j < n:
                    dc = text[j]
                    if dc == "\\" and j + 1 < n:
                        j += 2
                        continue
                    if dc == '"':
                        closed = True
                        j += 1
                        break
                    if dc == "`":
                        has_subst = True
                        k = j + 1
                        buf = []
                        bclosed = False
                        while k < n:
                            if text[k] == "\\" and k + 1 < n:
                                buf.append(text[k + 1])
                                k += 2
                                continue
                            if text[k] == "`":
                                bclosed = True
                                k += 1
                                break
                            buf.append(text[k])
                            k += 1
                        if not bclosed or _contains_dangerous_shell("".join(buf)):
                            return None
                        j = k
                        continue
                    if dc == "$" and j + 1 < n and text[j + 1] == "(":
                        has_subst = True
                        inner, end = _consume_dollar_paren(text, j)
                        if inner is None or _contains_dangerous_shell(inner):
                            return None
                        j = end
                        continue
                    j += 1
                if not closed:
                    return None
                i = j
                continue
            if c == "`":
                has_subst = True
                k = i + 1
                buf = []
                bclosed = False
                while k < n:
                    if text[k] == "\\" and k + 1 < n:
                        buf.append(text[k + 1])
                        k += 2
                        continue
                    if text[k] == "`":
                        bclosed = True
                        k += 1
                        break
                    buf.append(text[k])
                    k += 1
                if not bclosed or _contains_dangerous_shell("".join(buf)):
                    return None
                i = k
                continue
            if c == "$" and i + 1 < n and text[i + 1] == "(":
                has_subst = True
                inner, end = _consume_dollar_paren(text, i)
                if inner is None or _contains_dangerous_shell(inner):
                    return None
                i = end
                continue
            if c == "$" and i + 1 < n and text[i + 1] == "{":
                depth = 1
                j = i + 2
                while j < n and depth > 0:
                    if text[j] == "\\" and j + 1 < n:
                        j += 2
                        continue
                    if text[j] == "{":
                        depth += 1
                    elif text[j] == "}":
                        depth -= 1
                    j += 1
                if depth != 0:
                    return None
                i = j
                continue
            if c in "<>" and i + 1 < n and text[i + 1] == "(":
                return None  # process substitution: fail closed
            i += 1

        word = text[start:i]
        # Handle fd-prefixed redirections like 2>&1 or 2>
        if word.isdigit() and i < n and text[i] in "<>":
            op_start = i
            matched_r = None
            for rop in (">>", "<<-", "<<", "<<<", ">&", "<&", "<>", ">", "<"):
                if text.startswith(rop, op_start):
                    matched_r = rop
                    break
            if matched_r:
                tokens.append(("OP", word + matched_r, False))
                i = op_start + len(matched_r)
                continue
        tokens.append(("WORD", word, has_subst))
    return tokens


def _resolve_word(raw, env_vars, *, allow_tilde=True):
    """Statically resolve a shell word using known `env_vars`. Returns str or None (fail closed)."""
    if not isinstance(raw, str) or raw == "":
        return None
    out = []
    i, n = 0, len(raw)
    in_sq = False
    in_dq = False
    while i < n:
        ch = raw[i]
        if in_sq:
            if ch == "'":
                in_sq = False
            else:
                out.append(ch)
            i += 1
            continue
        if in_dq:
            if ch == '"':
                in_dq = False
                i += 1
                continue
            if ch == "\\" and i + 1 < n:
                nxt = raw[i + 1]
                if nxt in '\\"$`':
                    out.append(nxt)
                elif nxt == "\n":
                    pass
                else:
                    out.append("\\" + nxt)
                i += 2
                continue
            if ch == "`":
                return None
            if ch == "$":
                val, nxt_i = _expand_var(raw, i, env_vars, quoted=True)
                if val is None:
                    return None
                out.append(val)
                i = nxt_i
                continue
            out.append(ch)
            i += 1
            continue
        # Unquoted
        if ch == "'":
            in_sq = True
            i += 1
            continue
        if ch == '"':
            in_dq = True
            i += 1
            continue
        if ch == "\\" and i + 1 < n:
            if raw[i + 1] != "\n":
                out.append(raw[i + 1])
            i += 2
            continue
        if ch == "`":
            return None
        if ch in "*?[]{}":
            return None  # reject globs and brace expansions
        if ch == "~" and i == 0 and allow_tilde:
            if n == 1 or raw[1] == "/":
                home = env_vars.get("HOME")
                if not isinstance(home, str) or not home:
                    return None
                out.append(home)
                i += 1
                continue
            return None  # ~otheruser: fail closed
        if ch == "$":
            val, nxt_i = _expand_var(raw, i, env_vars, quoted=False)
            if val is None:
                return None
            out.append(val)
            i = nxt_i
            continue
        out.append(ch)
        i += 1
    if in_sq or in_dq:
        return None
    return "".join(out)


def _expand_var(raw, pos, env_vars, *, quoted):
    """Expand $VAR, ${VAR}, or ${VAR:?msg} from `env_vars`. Fail closed on anything else."""
    n = len(raw)
    if pos + 1 >= n:
        return "$", pos + 1
    nxt = raw[pos + 1]
    if nxt in "('\"":
        return None, -1  # $(...), $'...', $"..."
    if nxt == "{":
        end = raw.find("}", pos + 2)
        if end < 0:
            return None, -1
        inner = raw[pos + 2:end]
        m = _BRACE_VAR_RE.match(inner)
        if not m:
            return None, -1
        name = m.group(1)
        next_pos = end + 1
    else:
        j = pos + 1
        if not (raw[j].isalpha() or raw[j] == "_"):
            return None, -1
        while j < n and (raw[j].isalnum() or raw[j] == "_"):
            j += 1
        name = raw[pos + 1:j]
        next_pos = j
    val = env_vars.get(name)
    if not isinstance(val, str) or not val:
        return None, -1
    if not quoted and any(c in val for c in " \t\n*?[]"):
        return None, -1  # unquoted expansion could word-split or glob
    return val, next_pos


def _literal_command_word(raw):
    """Return unquoted command word if purely static (no $, `, or globs), else None."""
    if not raw or "$" in raw or "`" in raw:
        return None
    out = []
    i, n = 0, len(raw)
    in_sq = False
    in_dq = False
    while i < n:
        ch = raw[i]
        if in_sq:
            if ch == "'":
                in_sq = False
            else:
                out.append(ch)
            i += 1
        elif in_dq:
            if ch == '"':
                in_dq = False
                i += 1
            elif ch == "\\" and i + 1 < n:
                out.append(raw[i + 1])
                i += 2
            else:
                out.append(ch)
                i += 1
        elif ch == "'":
            in_sq = True
            i += 1
        elif ch == '"':
            in_dq = True
            i += 1
        elif ch == "\\" and i + 1 < n:
            out.append(raw[i + 1])
            i += 2
        elif ch in "*?[]{}":
            return None
        else:
            out.append(ch)
            i += 1
    if in_sq or in_dq or not out:
        return None
    return "".join(out)


def _strip_redirections(cmd_tokens):
    """Remove redirection operators and their target words from a simple command."""
    out = []
    i, n = 0, len(cmd_tokens)
    while i < n:
        kind, raw, subst = cmd_tokens[i]
        if kind == "OP" and _FD_REDIR_RE.match(raw):
            # >&1 / <&0 may be inline or followed by a target word
            if raw.endswith(">&") or raw.endswith("<&"):
                if i + 1 < n and cmd_tokens[i + 1][0] == "WORD":
                    i += 2
                    continue
            if i + 1 < n and cmd_tokens[i + 1][0] == "WORD":
                i += 2
            else:
                i += 1
            continue
        out.append((kind, raw, subst))
        i += 1
    return out


def _validate_rm_target(resolved, roots, *, check_fs=True):
    """Return the matched scratch root when `resolved` is strictly inside it, else None."""
    if not isinstance(resolved, str) or not resolved or not resolved.startswith("/"):
        return None
    if "\0" in resolved or "\n" in resolved or "\r" in resolved:
        return None
    if ".." in resolved.split("/"):
        return None
    norm = posixpath.normpath(resolved)
    matched_root = None
    for root in roots:
        if _is_strict_subpath(norm, root):
            matched_root = root
            break
    if not matched_root:
        return None
    if check_fs and os.path.isdir(matched_root):
        real_root = os.path.realpath(matched_root)
        # Check every existing ancestor directory below matched_root for symlink escape
        rel = posixpath.relpath(norm, matched_root)
        parts = rel.split("/")
        cur = matched_root
        for part in parts[:-1]:
            cur = os.path.join(cur, part)
            if os.path.lexists(cur):
                real_cur = os.path.realpath(cur)
                if real_cur != real_root and not _is_strict_subpath(real_cur, real_root):
                    return None
        # Trailing slash on a symlink leaf can follow the symlink
        if resolved.endswith("/") and os.path.islink(norm):
            return None
    return matched_root


def _validate_rm_args(arg_tokens, env_vars, roots, *, check_fs=True):
    """Validate all arguments of one `rm` invocation. Return (matched_root, [targets]) or None."""
    targets = []
    end_opts = False
    matched_root = None
    for _kind, raw, has_subst in arg_tokens:
        if has_subst:
            return None
        if not end_opts and raw == "--":
            end_opts = True
            continue
        if not end_opts and raw.startswith("-") and raw != "-":
            # Must be a static known rm flag (never --no-preserve-root or variable flag)
            lit = _literal_command_word(raw)
            if lit is None:
                return None
            if lit.startswith("--"):
                if lit not in _ALLOWED_RM_LONG_FLAGS:
                    return None
            else:
                if len(lit) < 2 or any(c not in _ALLOWED_RM_SHORT_FLAGS for c in lit[1:]):
                    return None
            continue
        resolved = _resolve_word(raw, env_vars)
        if resolved is None:
            return None
        root = _validate_rm_target(resolved, roots, check_fs=check_fs)
        if root is None:
            return None
        matched_root = matched_root or root
        targets.append(posixpath.normpath(resolved))
    if not targets:
        return None
    return matched_root, targets


def _split_segments(tokens):
    """Split token list into [(preceding_op, [tokens])] segments separated by control operators."""
    segments = []
    cur = []
    prev_op = None
    for tok in tokens:
        if tok[0] == "OP" and tok[1] in _CONTROL_OPS:
            if cur or tok[1] in ("(", ")"):
                if cur:
                    segments.append((prev_op, cur))
                    cur = []
                if tok[1] in ("(", ")"):
                    segments.append((tok[1], []))
            prev_op = tok[1]
        else:
            cur.append(tok)
    if cur:
        segments.append((prev_op, cur))
    return segments


def match_safe_scratchpad_rm(payload, *, home=None, tmpdir=None, check_fs=True):
    """Return `{"root": ..., "targets": [...]}` iff `payload` is a Bash call whose every `rm`
    statically targets only strict subdirectories of the seat's scratch temp root. Otherwise None."""
    if not isinstance(payload, dict):
        return None
    if payload.get("tool_name") != "Bash":
        return None
    ti = payload.get("tool_input")
    if not isinstance(ti, dict):
        return None
    command = ti.get("command")
    if not isinstance(command, str) or not command.strip() or len(command) > MAX_COMMAND_CHARS or "\0" in command:
        return None

    norm_home = _clean_abs_dir(home or os.path.expanduser("~"))
    if not norm_home:
        return None
    roots = allowed_scratch_roots(home=norm_home, tmpdir=tmpdir, scratchpad_dir=payload.get("scratchpad_dir"))
    if not roots:
        return None

    outer = _strip_heredocs(command)
    if outer is None:
        return None
    tokens = _tokenize_outer(outer)
    if tokens is None:
        return None

    env_vars = {"HOME": norm_home}
    norm_tmp = _clean_abs_dir(tmpdir)
    if norm_tmp and norm_tmp in roots:
        env_vars["TMPDIR"] = norm_tmp
        env_vars["CLAUDE_CODE_TMPDIR"] = norm_tmp

    branch_depth = 0
    and_assigned = set()   # variables assigned conditionally after `&&` in the current chain
    in_or_branch = False
    rm_count = 0
    all_targets = []
    first_root = None

    for prev_op, seg in _split_segments(tokens):
        if prev_op == "(":
            branch_depth += 1
            continue
        if prev_op == ")":
            branch_depth = max(0, branch_depth - 1)
            continue
        if prev_op in (";", "\n", "&", "|", "|&", ";;", ";&", ";;&"):
            for name in and_assigned:
                env_vars[name] = None
            and_assigned.clear()
            in_or_branch = False
        elif prev_op == "||":
            for name in and_assigned:
                env_vars[name] = None
            and_assigned.clear()
            in_or_branch = True

        cmd_tokens = _strip_redirections(seg)
        if not cmd_tokens:
            continue

        # Consume leading shell flow-control keywords cleanly
        idx = 0
        while idx < len(cmd_tokens) and cmd_tokens[idx][0] == "WORD":
            w = cmd_tokens[idx][1]
            if w in _OPEN_BRANCH_KEYWORDS:
                branch_depth += 1
                if w == "for" and idx + 1 < len(cmd_tokens) and _VAR_NAME_RE.match(cmd_tokens[idx + 1][1]):
                    env_vars[cmd_tokens[idx + 1][1]] = None
                    idx = len(cmd_tokens)  # rest of `for x in ...` is the iteration header
                    break
                if w == "case":
                    idx = len(cmd_tokens)
                    break
                idx += 1
                continue
            if w in _CLOSE_BRANCH_KEYWORDS:
                branch_depth = max(0, branch_depth - 1)
                idx += 1
                continue
            if w in ("then", "do", "else", "elif", "!", "{", "}"):
                if w == "{":
                    branch_depth += 1
                elif w == "}":
                    branch_depth = max(0, branch_depth - 1)
                idx += 1
                continue
            break

        cmd_tokens = cmd_tokens[idx:]
        if not cmd_tokens:
            continue

        # Handle `export VAR=val`, `local VAR=val`, `readonly VAR=val`, `unset VAR`, `read VAR`
        first_word = cmd_tokens[0][1]
        if first_word in ("export", "local", "readonly", "declare", "typeset"):
            for _k, tok_raw, tok_subst in cmd_tokens[1:]:
                if tok_raw.startswith("-"):
                    continue
                m = _ASSIGN_PREFIX_RE.match(tok_raw)
                if m:
                    vname, vraw = m.group(1), m.group(2)
                    if tok_subst or branch_depth > 0 or in_or_branch:
                        env_vars[vname] = None
                    else:
                        resolved = _resolve_word(vraw, env_vars)
                        env_vars[vname] = resolved
                        if prev_op == "&&":
                            and_assigned.add(vname)
                        else:
                            and_assigned.discard(vname)
            continue
        if first_word in _UNSET_AND_LOOP_KEYWORDS:
            for _k, tok_raw, _s in cmd_tokens[1:]:
                if _VAR_NAME_RE.match(tok_raw):
                    env_vars[tok_raw] = None
            continue

        # Consume leading VAR=VALUE assignments
        assigns = []
        pos = 0
        while pos < len(cmd_tokens):
            _k, tok_raw, tok_subst = cmd_tokens[pos]
            if "+=" in tok_raw:
                lhs = tok_raw.split("+=", 1)[0]
                if _VAR_NAME_RE.match(lhs):
                    env_vars[lhs] = None
                    pos += 1
                    continue
            m = _ASSIGN_PREFIX_RE.match(tok_raw)
            if m:
                assigns.append((m.group(1), m.group(2), tok_subst))
                pos += 1
                continue
            break

        if pos == len(cmd_tokens):
            # Pure assignment command: persists to following commands if unconditional
            for vname, vraw, vsubst in assigns:
                if vsubst or branch_depth > 0 or in_or_branch:
                    env_vars[vname] = None
                else:
                    resolved = _resolve_word(vraw, env_vars)
                    env_vars[vname] = resolved
                    if prev_op == "&&":
                        and_assigned.add(vname)
                    else:
                        and_assigned.discard(vname)
            continue

        # Peel safe command wrappers (`command`, `builtin`, `nohup`, `time`, `nice`, `ionice`, `env`)
        while pos < len(cmd_tokens):
            _k, w_raw, w_subst = cmd_tokens[pos]
            if w_subst:
                return None
            lit = _literal_command_word(w_raw)
            if lit is None:
                return None  # dynamic command word (e.g. $CMD or $(echo rm)): fail closed
            base = posixpath.basename(lit)
            if base == "env":
                pos += 1
                while pos < len(cmd_tokens):
                    t_raw = cmd_tokens[pos][1]
                    if t_raw == "--":
                        pos += 1
                        break
                    if t_raw.startswith("-"):
                        return None  # env flags (like -S) can hide commands: fail closed
                    if _ASSIGN_PREFIX_RE.match(t_raw):
                        pos += 1
                        continue
                    break
                continue
            if base in _PREFIX_WRAPPERS:
                pos += 1
                while pos < len(cmd_tokens) and cmd_tokens[pos][1].startswith("-"):
                    if cmd_tokens[pos][1] == "--":
                        pos += 1
                        break
                    pos += 1
                continue
            break

        if pos >= len(cmd_tokens):
            continue

        _k, cmd_raw, cmd_subst = cmd_tokens[pos]
        if cmd_subst:
            return None
        cmd_lit = _literal_command_word(cmd_raw)
        if cmd_lit is None:
            return None
        cmd_base = posixpath.basename(cmd_lit)

        if cmd_base in _FORBIDDEN_COMMANDS:
            return None
        if cmd_base == "find":
            for _k, a_raw, _s in cmd_tokens[pos + 1:]:
                a_lit = _literal_command_word(a_raw)
                if a_lit in ("-delete", "-exec", "-execdir", "-ok", "-okdir"):
                    return None
        if cmd_base == "rm":
            rm_count += 1
            res = _validate_rm_args(cmd_tokens[pos + 1:], env_vars, roots, check_fs=check_fs)
            if res is None:
                return None
            root, targets = res
            first_root = first_root or root
            all_targets.extend(targets)

    if rm_count == 0 or not all_targets:
        return None
    return {"root": first_root, "targets": all_targets}
