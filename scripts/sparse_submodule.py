"""Manage only the Git submodules enrolled in a consumer's v1 manifest."""

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import NamedTemporaryFile


MANIFEST = ".sparse-submodules.json"
FILTER_REJECTED = "sparseSubmodules.filterRejected"
FIELDS = {"name", "path", "url", "commit", "sparse_paths", "mode"}
NAME = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]*")
OID = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})")


class LifecycleError(Exception):
    pass


def require(condition, message):
    if not condition:
        raise LifecycleError(message)


def git(cwd, *args, data=None, allowed=(0,), offline=False):
    flags = ["--no-lazy-fetch", "--no-optional-locks"] if offline else []
    result = subprocess.run(
        ["git", *flags, *args], cwd=cwd, input=data, capture_output=True,
        text=True, errors="surrogateescape", check=False,
    )
    if result.returncode not in allowed:
        detail = result.stderr.strip() or f"exit {result.returncode}"
        raise LifecycleError(f"git {args[0]}: {detail}")
    return result


def relative_path(value):
    return (
        isinstance(value, str)
        and all(part not in ("", ".", "..", ".git") for part in value.split("/"))
        and not any(ord(character) < 32 or character == "\\" for character in value)
    )


def unique_object(pairs):
    fields = {}
    for key, value in pairs:
        require(key not in fields, f"duplicate manifest field {key!r}")
        fields[key] = value
    return fields


def load_manifest(root):
    path = root / MANIFEST
    require(not path.is_symlink(), f"{MANIFEST}: symbolic link")
    document = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_object)
    require(isinstance(document, dict) and set(document) == {"version", "entries"}, "invalid manifest object")
    require(type(document["version"]) is int and document["version"] == 1, "expected manifest version 1")
    entries = document["entries"]
    require(isinstance(entries, list) and entries, "expected a nonempty entries list")
    names, paths = set(), set()
    for entry in entries:
        require(isinstance(entry, dict) and set(entry) == FIELDS, "invalid manifest entry fields")
        name, path = entry["name"], entry["path"]
        require(isinstance(name, str) and NAME.fullmatch(name), "invalid submodule name")
        require(relative_path(path), f"{name}: invalid submodule path")
        require(name not in names and path not in paths, f"{name}: duplicate name or path")
        names.add(name)
        paths.add(path)
        url, pin = entry["url"], entry["commit"]
        require(isinstance(url, str) and url and url == url.strip(), f"{name}: invalid URL")
        require(not any(ord(character) < 32 for character in url), f"{name}: invalid URL")
        require(isinstance(pin, str) and OID.fullmatch(pin), f"{name}: expected a full lowercase commit ID")
        require(entry["mode"] == "cone", f"{name}: expected cone mode")
        cone = entry["sparse_paths"]
        require(isinstance(cone, list) and cone and all(map(relative_path, cone)), f"{name}: invalid sparse paths")
        require(len(cone) == len(set(cone)), f"{name}: duplicate sparse paths")
    return document


def config(cwd, key, *scope):
    result = git(cwd, "config", *scope, "--null", "--get-all", key, allowed=(0, 1), offline=True)
    return result.stdout.split("\0")[:-1]


def index_entry(root, path):
    records = git(root, "ls-files", "--stage", "-z", "--", f":(literal){path}", offline=True).stdout.split("\0")[:-1]
    require(len(records) == 1, f"{path}: expected one index entry")
    metadata, indexed_path = records[0].split("\t", 1)
    mode, oid, stage = metadata.split()
    require(stage == "0" and indexed_path == path, f"{path}: expected a resolved index entry")
    return mode, oid


def registration(root, entry):
    name, path = entry["name"], entry["path"]
    require(not (root / ".gitmodules").is_symlink(), ".gitmodules: symbolic link")
    for field in ("path", "url"):
        configured = config(root, f"submodule.{name}.{field}", "--file", ".gitmodules")
        require(configured == [entry[field]], f"{path}: {field} disagrees with .gitmodules")
    require(index_entry(root, path) == ("160000", entry["commit"]), f"{path}: gitlink and manifest pin disagree")
    directory = root / path
    require(directory.resolve() == directory, f"{path}: symbolic link in submodule path")
    return directory


def module_gitdir(root, entry):
    result = git(root, "rev-parse", "--path-format=absolute", "--git-path", f"modules/{entry['name']}", offline=True)
    return Path(result.stdout.rstrip("\n"))


def initialized(root, entry, directory):
    git_marker = directory / ".git"
    if not git_marker.exists() and not git_marker.is_symlink():
        return False
    require(not git_marker.is_symlink(), f"{entry['path']}: symbolic .git link")
    actual_root = git(directory, "rev-parse", "--show-toplevel", offline=True).stdout.rstrip("\n")
    actual_gitdir = git(directory, "rev-parse", "--absolute-git-dir", offline=True).stdout.rstrip("\n")
    require(Path(actual_root) == directory, f"{entry['path']}: invalid submodule worktree")
    require(Path(actual_gitdir) == module_gitdir(root, entry), f"{entry['path']}: unexpected submodule Git directory")
    require(config(directory, "remote.origin.url", "--local") == [entry["url"]], f"{entry['path']}: origin URL drift")
    require(not config(directory, FILTER_REJECTED, "--local"), f"{entry['path']}: partial-clone filter was rejected; inspect the clone before retrying")
    return True


def require_clean(directory):
    result = git(directory, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching", offline=True)
    require(not result.stdout, f"{directory}: modified or untracked content")


def verify(root, entry, directory):
    require(initialized(root, entry, directory), f"{entry['path']}: submodule is not initialized")
    head = git(directory, "rev-parse", "HEAD", offline=True).stdout.strip()
    require(head == entry["commit"], f"{entry['path']}: HEAD differs from manifest pin")
    for key in ("core.sparseCheckout", "core.sparseCheckoutCone"):
        value = git(directory, "config", "--type=bool", "--get", key, allowed=(0, 1), offline=True).stdout.strip()
        require(value == "true", f"{entry['path']}: {key} is disabled")
    cone = git(directory, "-c", "core.quotePath=false", "sparse-checkout", "list", offline=True).stdout.splitlines()
    require(sorted(cone) == sorted(entry["sparse_paths"]), f"{entry['path']}: sparse directory drift")
    require_clean(directory)


def checkout_pin(directory, entry):
    pin = entry["commit"]
    result = git(directory, "cat-file", "-t", pin, offline=True, allowed=(0, 128))
    if result.returncode:
        git(directory, "fetch", "--no-tags", "origin", pin)
        result = git(directory, "cat-file", "-t", pin, offline=True)
    require(result.stdout.strip() == "commit", f"{entry['path']}: pin does not identify a commit")
    git(directory, "checkout", "--detach", pin)


def sync(root, entry, directory):
    if initialized(root, entry, directory):
        index = git(directory, "rev-parse", "--path-format=absolute", "--git-path", "index", offline=True).stdout.rstrip("\n")
        unfinished_clone = not Path(index).exists() and set(directory.iterdir()) == {directory / ".git"}
        if not unfinished_clone:
            require_clean(directory)
    else:
        require(not directory.exists() or directory.is_dir() and not any(directory.iterdir()), f"{entry['path']}: target is not empty")
        gitdir = module_gitdir(root, entry)
        require(not gitdir.exists() and not gitdir.is_symlink(), f"{entry['path']}: existing module Git directory requires inspection")
        git(root, "submodule", "init", "--", entry["path"])
        gitdir.parent.mkdir(parents=True, exist_ok=True)
        clone = git(root, "clone", "--filter=blob:none", "--no-checkout", "--separate-git-dir", str(gitdir), "--", entry["url"], entry["path"])
        if "filtering not recognized" in clone.stderr:
            git(directory, "config", "--local", FILTER_REJECTED, "true")
            raise LifecycleError(f"{entry['path']}: owner did not accept the partial-clone filter")
    git(directory, "sparse-checkout", "set", "--cone", "--", *entry["sparse_paths"])
    checkout_pin(directory, entry)
    verify(root, entry, directory)


def replace_index(root, manifest_mode, manifest_oid, module_path, pin):
    updates = f"{manifest_mode} {manifest_oid}\t{MANIFEST}\0" f"160000 {pin}\t{module_path}\0"
    git(root, "update-index", "-z", "--index-info", data=updates)


def bump(root, document, entry, directory, target):
    require(OID.fullmatch(target), "bump requires a full lowercase commit ID")
    verify(root, entry, directory)
    for flags in ((), ("--cached",)):
        result = git(root, "diff", *flags, "--quiet", "--", MANIFEST, entry["path"], allowed=(0, 1), offline=True)
        require(result.returncode == 0, "commit existing changes to the manifest and gitlink before bumping")
    git(directory, "fetch", "--no-tags", "origin", "refs/heads/main")
    result = git(directory, "cat-file", "-t", target, offline=True)
    require(result.stdout.strip() == "commit", "bump target must be a commit")
    ancestry = git(directory, "merge-base", "--is-ancestor", target, "FETCH_HEAD", allowed=(0, 1), offline=True)
    require(ancestry.returncode == 0, "bump target is not published on owner main")
    old_pin = entry["commit"]
    mode, old_manifest_oid = index_entry(root, MANIFEST)
    require(mode == "100644", f"{MANIFEST}: expected a tracked regular manifest")
    entry["commit"] = target
    content = json.dumps(document, indent=2, ensure_ascii=False) + "\n"
    new_manifest_oid = git(root, "hash-object", "-w", "--stdin", data=content).stdout.strip()
    index_changed = False
    temporary = None
    try:
        with NamedTemporaryFile(mode="w", encoding="utf-8", dir=root, delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(content)
        temporary.chmod((root / MANIFEST).stat().st_mode & 0o777)
        checkout_pin(directory, entry)
        verify(root, entry, directory)
        replace_index(root, mode, new_manifest_oid, entry["path"], target)
        index_changed = True
        os.replace(temporary, root / MANIFEST)
    except (LifecycleError, OSError):
        if index_changed:
            replace_index(root, mode, old_manifest_oid, entry["path"], old_pin)
        git(directory, "checkout", "--detach", old_pin)
        raise
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="command", required=True)
    for action in ("init", "sync", "check", "audit"):
        actions.add_parser(action)
    move = actions.add_parser("bump")
    move.add_argument("name")
    move.add_argument("commit")
    args = parser.parse_args()
    try:
        root_path = git(Path.cwd(), "rev-parse", "--show-toplevel", offline=True).stdout.rstrip("\n")
        root = Path(root_path).resolve()
        document = load_manifest(root)
        entries = document["entries"]
        if args.command == "bump":
            match = next((entry for entry in entries if entry["name"] == args.name), None)
            require(match is not None, f"unknown submodule {args.name!r}")
            bump(root, document, match, registration(root, match), args.commit)
            print(f"{match['path']}: bumped to {match['commit']}")
            return 0
        failed = False
        for entry in entries:
            try:
                directory = registration(root, entry)
                if args.command in ("init", "sync"):
                    sync(root, entry, directory)
                else:
                    verify(root, entry, directory)
                print(f"{entry['path']}: OK {entry['commit']}")
            except LifecycleError as error:
                if args.command != "audit":
                    raise
                print(f"{entry['path']}: FAIL: {error}", file=sys.stderr)
                failed = True
        return int(failed)
    except (LifecycleError, OSError, ValueError) as error:
        print(f"sparse-submodule: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
