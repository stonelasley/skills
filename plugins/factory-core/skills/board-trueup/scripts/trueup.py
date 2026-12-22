"""True up a GitHub Projects v2 board Status from linked PR state.

Rules (open issues only; closed issues are never touched):
  - has an open, non-draft linked PR and Status != "In review"           -> In review
  - has a merged linked PR, no open PR, Status not in Review/QA/Done     -> QA

A PR is linked to an issue by a closing reference ("Closes #N") or by a head
branch named <issue>-<slug> (optionally zero-padded).

Board, status names and repo come from the repo's .factory/config.json (`board.*`),
read through the plugin's lib/config.mjs.

Usage: python -I trueup.py [--dry-run] [--merged-limit N] [--json OUT]
"""

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

CONFIG_JS = Path(__file__).resolve().parents[3] / "lib" / "config.mjs"


def load_config():
    r = subprocess.run(["node", str(CONFIG_JS)], capture_output=True, text=True, encoding="utf-8")
    if r.returncode != 0:
        sys.exit(f"factory config failed: {r.stderr.strip()}")
    return json.loads(r.stdout)


def repo_slug():
    r = subprocess.run(["gh", "api", "repos/{owner}/{repo}", "--jq", ".full_name"],
                       capture_output=True, text=True, encoding="utf-8")
    if r.returncode != 0:
        sys.exit(f"gh api repos/{{owner}}/{{repo}} failed: {r.stderr.strip()}")
    return r.stdout.strip()


CFG = load_config()
BOARD = CFG["board"]
if BOARD.get("number") is None:
    sys.exit("no board configured: set board.number (and board.owner) in .factory/config.json")
ORG, REPO = repo_slug().split("/", 1)
OWNER = BOARD.get("owner") or ORG
OWNER_TYPE = "user" if BOARD.get("ownerType") == "user" else "organization"
PROJECT_NUMBER = int(BOARD["number"])
STATUS_FIELD = BOARD.get("statusField") or "Status"
REVIEW, QA, DONE = BOARD["reviewStatus"], BOARD["qaStatus"], BOARD["doneStatus"]
BRANCH_RE = re.compile(r"^0*(\d+)-")


def gh(*args):
    r = subprocess.run(["gh", *args], capture_output=True, text=True, encoding="utf-8")
    if r.returncode != 0:
        sys.exit(f"gh {' '.join(args[:3])} failed: {r.stderr.strip()}")
    return json.loads(r.stdout)


def graphql(query, **variables):
    args = ["api", "graphql", "-f", "query=" + query]
    for k, v in variables.items():
        if v is not None:
            args += ["-f", f"{k}={v}"]
    return gh(*args)["data"]


def project_meta():
    q ="""query{%s(login:%s){projectV2(number:%d){id
      field(name:%s){... on ProjectV2SingleSelectField{id options{id name}}}}}}""" % (
        OWNER_TYPE, json.dumps(OWNER), PROJECT_NUMBER, json.dumps(STATUS_FIELD))
    p = graphql(q)[OWNER_TYPE]["projectV2"]
    return p["id"], p["field"]["id"], {o["name"]: o["id"] for o in p["field"]["options"]}


def board_issues(project_id):
    q = """query($c:String){node(id:"%s"){... on ProjectV2{items(first:100, after:$c){
      pageInfo{hasNextPage endCursor}
      nodes{id fieldValueByName(name:%s){... on ProjectV2ItemFieldSingleSelectValue{name}}
        content{... on Issue{number title state url repository{nameWithOwner}
          closedByPullRequestsReferences(first:20, includeClosedPrs:true){
            nodes{number state isDraft url repository{nameWithOwner}}}}}}}}}}""" % (project_id, json.dumps(STATUS_FIELD))
    out, cursor = [], None
    while True:
        items = graphql(q, c=cursor)["node"]["items"]
        for n in items["nodes"]:
            c = n["content"]
            if not c or "number" not in c:
                continue
            out.append({
                "item": n["id"],
                "status": (n["fieldValueByName"] or {}).get("name"),
                "repo": c["repository"]["nameWithOwner"],
                "number": c["number"],
                "title": c["title"],
                "state": c["state"],
                "url": c["url"],
                "prs": {
                    (p["repository"]["nameWithOwner"], p["number"]): {
                        "state": p["state"], "draft": p["isDraft"], "url": p["url"], "via": "closes"}
                    for p in c["closedByPullRequestsReferences"]["nodes"]
                },
            })
        if not items["pageInfo"]["hasNextPage"]:
            return out
        cursor = items["pageInfo"]["endCursor"]


def add_branch_links(issues, merged_limit):
    by_number = {i["number"]: i for i in issues if i["repo"] == f"{ORG}/{REPO}"}
    for state, limit in (("open", 1000), ("merged", merged_limit)):
        prs = gh("pr", "list", "-R", f"{ORG}/{REPO}", "--state", state, "--limit", str(limit),
                 "--json", "number,headRefName,isDraft,url")
        for p in prs:
            m = BRANCH_RE.match(p["headRefName"])
            issue = by_number.get(int(m.group(1))) if m else None
            key = (f"{ORG}/{REPO}", p["number"])
            if issue and key not in issue["prs"]:
                issue["prs"][key] = {"state": state.upper(), "draft": p["isDraft"], "url": p["url"], "via": "branch"}


def plan(issues):
    moves, skipped = [], []
    for i in issues:
        if i["state"] != "OPEN":
            continue
        prs = i["prs"].values()
        open_ready = [p for p in prs if p["state"] == "OPEN" and not p["draft"]]
        open_draft = [p for p in prs if p["state"] == "OPEN" and p["draft"]]
        merged = [p for p in prs if p["state"] == "MERGED"]
        if open_ready:
            if i["status"] != REVIEW:
                moves.append((i, REVIEW, open_ready))
        elif open_draft:
            if i["status"] != REVIEW:
                skipped.append((i, "only draft PRs open", open_draft))
        elif merged and i["status"] not in (REVIEW, QA, DONE):
            moves.append((i, QA, merged))
    return moves, skipped


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--merged-limit", type=int, default=300, help="recent merged PRs scanned for branch-name links")
    ap.add_argument("--json", help="write the plan/results as JSON here")
    a = ap.parse_args()

    project_id, field_id, options = project_meta()
    issues = board_issues(project_id)
    add_branch_links(issues, a.merged_limit)
    moves, skipped = plan(issues)

    mutation = """mutation($p:ID!,$f:ID!,$i:ID!,$o:String!){updateProjectV2ItemFieldValue(
      input:{projectId:$p,itemId:$i,fieldId:$f,value:{singleSelectOptionId:$o}}){projectV2Item{id}}}"""
    results = []
    for issue, target, prs in moves:
        outcome = "planned"
        if not a.dry_run:
            r = subprocess.run(["gh", "api", "graphql", "-f", "query=" + mutation, "-f", f"p={project_id}",
                                "-f", f"f={field_id}", "-f", f"i={issue['item']}", "-f", f"o={options[target]}"],
                               capture_output=True, text=True, encoding="utf-8")
            outcome = "ok" if r.returncode == 0 else "FAILED: " + r.stderr.strip()[:200]
        results.append({"repo": issue["repo"], "number": issue["number"], "title": issue["title"], "url": issue["url"],
                        "from": issue["status"], "to": target, "outcome": outcome,
                        "prs": [{"number": k[1], **v} for k, v in issue["prs"].items() if v in prs]})

    report = {"dry_run": a.dry_run, "issues_scanned": len(issues), "moves": results,
              "skipped": [{"repo": i["repo"], "number": i["number"], "title": i["title"], "status": i["status"],
                           "reason": why, "prs": [p["url"] for p in prs]} for i, why, prs in skipped]}
    if a.json:
        with open(a.json, "w", encoding="utf-8") as f:
            json.dump(report, f, indent=2)

    print(f"scanned {len(issues)} board issues; {len(results)} move(s){' (dry run)' if a.dry_run else ''}")
    for r in results:
        prs = ", ".join(f"#{p['number']}{' (branch)' if p['via'] == 'branch' else ''}" for p in r["prs"])
        print(f"  [{r['outcome']}] {r['repo'].split('/')[1]}#{r['number']} {r['from']} -> {r['to']}  PR {prs}  {r['title'][:70]}")
    for s in report["skipped"]:
        print(f"  [skipped: {s['reason']}] {s['repo'].split('/')[1]}#{s['number']} [{s['status']}] {s['title'][:70]}")
    if any(r["outcome"].startswith("FAILED") for r in results):
        sys.exit(1)


if __name__ == "__main__":
    main()
