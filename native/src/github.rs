//! A small blocking GitHub client: REST for the pull request, its files and file contents,
//! GraphQL for review threads, the viewer's pending review and viewed flags.
//! Callers run it on a background thread.

use crate::core::anchor::{NewThread, Side};
use anyhow::{Context as _, Result, anyhow, bail};
use serde_json::{Value, json};
use std::collections::HashMap;

pub struct GitHub {
    http: reqwest::blocking::Client,
    token: String,
}

#[derive(Debug, Clone)]
pub struct PrInfo {
    pub owner: String,
    pub repo: String,
    pub number: u64,
    pub node_id: String,
    pub title: String,
    pub author: String,
    pub base_ref: String,
    pub head_ref: String,
    pub base_sha: String,
    pub head_sha: String,
}

#[derive(Debug, Clone)]
pub struct PrFile {
    pub filename: String,
    pub status: String,
    pub additions: u64,
    pub deletions: u64,
    pub patch: Option<String>,
}

#[derive(Debug, Clone)]
pub struct Comment {
    pub id: String,
    pub author: String,
    pub body: String,
    pub created_at: String,
    pub pending: bool,
}

#[derive(Debug, Clone)]
pub struct Thread {
    /// GraphQL node id; empty when read through REST.
    pub id: String,
    pub path: String,
    pub line: Option<usize>,
    pub original_line: Option<usize>,
    pub diff_side: Side,
    pub is_file: bool,
    pub is_resolved: bool,
    pub is_outdated: bool,
    pub comments: Vec<Comment>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReviewEvent {
    Comment,
    Approve,
    RequestChanges,
}

impl ReviewEvent {
    fn as_str(self) -> &'static str {
        match self {
            ReviewEvent::Comment => "COMMENT",
            ReviewEvent::Approve => "APPROVE",
            ReviewEvent::RequestChanges => "REQUEST_CHANGES",
        }
    }
}

/// Everything the review window shows about a pull request's comments.
#[derive(Debug, Clone, Default)]
pub struct ReviewThreads {
    pub threads: Vec<Thread>,
    pub pending_review_id: Option<String>,
    pub viewer_is_author: bool,
    pub viewer: String,
    pub viewed: HashMap<String, bool>,
    /// False when read through REST: no replies, resolving or pending review.
    pub writable: bool,
}

/// The token: `GH_TOKEN` or `GITHUB_TOKEN` first, then `gh auth token`.
pub fn find_token() -> Result<String> {
    for var in ["GH_TOKEN", "GITHUB_TOKEN"] {
        if let Ok(t) = std::env::var(var) {
            if !t.is_empty() {
                return Ok(t);
            }
        }
    }
    let out = std::process::Command::new("gh").args(["auth", "token"]).output().context("run `gh auth token`")?;
    let token = String::from_utf8(out.stdout)?.trim().to_string();
    if token.is_empty() {
        bail!("no GitHub token: set GH_TOKEN or sign in with `gh auth login`");
    }
    Ok(token)
}

impl GitHub {
    pub fn new(token: String) -> Result<Self> {
        let http = reqwest::blocking::Client::builder().user_agent("nbreview-native").build()?;
        Ok(Self { http, token })
    }

    fn get(&self, path: &str, accept: &str) -> Result<reqwest::blocking::Response> {
        let res = self
            .http
            .get(format!("https://api.github.com{path}"))
            .bearer_auth(&self.token)
            .header("Accept", accept)
            .header("X-GitHub-Api-Version", "2022-11-28")
            .send()?;
        Ok(res)
    }

    fn json(&self, path: &str) -> Result<Value> {
        let res = self.get(path, "application/vnd.github+json")?;
        let status = res.status();
        if !status.is_success() {
            bail!("GitHub {status} for {path}");
        }
        Ok(res.json()?)
    }

    pub fn graphql(&self, query: &str, variables: Value) -> Result<Value> {
        let res = self
            .http
            .post("https://api.github.com/graphql")
            .bearer_auth(&self.token)
            .json(&json!({ "query": query, "variables": variables }))
            .send()?;
        let payload: Value = res.json()?;
        if let Some(errors) = payload.get("errors").and_then(Value::as_array).filter(|e| !e.is_empty()) {
            let msgs: Vec<&str> = errors.iter().filter_map(|e| e["message"].as_str()).collect();
            bail!("GitHub GraphQL: {}", msgs.join("; "));
        }
        payload.get("data").cloned().ok_or_else(|| anyhow!("GitHub GraphQL: {}", payload["message"].as_str().unwrap_or("no data")))
    }

    pub fn get_pr(&self, owner: &str, repo: &str, number: u64) -> Result<PrInfo> {
        let pr = self.json(&format!("/repos/{owner}/{repo}/pulls/{number}"))?;
        let s = |v: &Value| v.as_str().unwrap_or_default().to_string();
        let (base_sha, head_sha) = (s(&pr["base"]["sha"]), s(&pr["head"]["sha"]));
        // When the base branch has moved on, its tip can already hold some of the pull request's
        // changes. Reading the old side at the merge base shows what GitHub shows.
        let merge_base = self
            .json(&format!("/repos/{owner}/{repo}/compare/{base_sha}...{head_sha}"))
            .ok()
            .and_then(|c| c["merge_base_commit"]["sha"].as_str().map(str::to_string));
        Ok(PrInfo {
            owner: owner.into(),
            repo: repo.into(),
            number,
            node_id: s(&pr["node_id"]),
            title: s(&pr["title"]),
            author: s(&pr["user"]["login"]),
            base_ref: s(&pr["base"]["ref"]),
            head_ref: s(&pr["head"]["ref"]),
            base_sha: merge_base.unwrap_or(base_sha),
            head_sha,
        })
    }

    pub fn list_files(&self, pr: &PrInfo) -> Result<Vec<PrFile>> {
        let mut files = Vec::new();
        for page in 1..=30 {
            let batch = self.json(&format!("/repos/{}/{}/pulls/{}/files?per_page=100&page={page}", pr.owner, pr.repo, pr.number))?;
            let items = batch.as_array().cloned().unwrap_or_default();
            let n = items.len();
            files.extend(items.into_iter().map(|f| PrFile {
                filename: f["filename"].as_str().unwrap_or_default().into(),
                status: f["status"].as_str().unwrap_or_default().into(),
                additions: f["additions"].as_u64().unwrap_or(0),
                deletions: f["deletions"].as_u64().unwrap_or(0),
                patch: f["patch"].as_str().map(str::to_string),
            }));
            if n < 100 {
                break;
            }
        }
        Ok(files)
    }

    /// Raw file content at a commit, or `None` when the file doesn't exist there.
    pub fn get_content(&self, pr: &PrInfo, path: &str, sha: &str) -> Result<Option<String>> {
        let encoded: Vec<String> = path.split('/').map(urlencode).collect();
        let res = self.get(&format!("/repos/{}/{}/contents/{}?ref={sha}", pr.owner, pr.repo, encoded.join("/")), "application/vnd.github.raw")?;
        if res.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !res.status().is_success() {
            bail!("GitHub {} fetching {path}", res.status());
        }
        Ok(Some(res.text()?))
    }

    pub fn get_threads(&self, pr: &PrInfo) -> Result<ReviewThreads> {
        let mut out = ReviewThreads::default();
        let mut after: Option<String> = None;
        loop {
            let data = self.graphql(
                "query($o:String!,$r:String!,$n:Int!,$after:String){viewer{login} repository(owner:$o,name:$r){pullRequest(number:$n){
                  viewerDidAuthor
                  reviews(states:PENDING, first:10){nodes{id viewerDidAuthor}}
                  files(first:100){nodes{path viewerViewedState}}
                  reviewThreads(first:100, after:$after){pageInfo{hasNextPage endCursor} nodes{
                    id path line originalLine diffSide subjectType isResolved isOutdated
                    comments(first:100){nodes{id body createdAt author{login} pullRequestReview{state}}}}}}}}",
                json!({ "o": pr.owner, "r": pr.repo, "n": pr.number, "after": after }),
            )?;
            let p = &data["repository"]["pullRequest"];
            out.viewer_is_author = p["viewerDidAuthor"].as_bool().unwrap_or(false);
            out.viewer = data["viewer"]["login"].as_str().unwrap_or_default().to_string();
            out.writable = true;
            if out.pending_review_id.is_none() {
                out.pending_review_id = p["reviews"]["nodes"]
                    .as_array()
                    .and_then(|r| r.iter().find(|r| r["viewerDidAuthor"].as_bool() == Some(true)))
                    .and_then(|r| r["id"].as_str().map(str::to_string));
            }
            for f in p["files"]["nodes"].as_array().into_iter().flatten() {
                out.viewed.insert(f["path"].as_str().unwrap_or_default().into(), f["viewerViewedState"] == "VIEWED");
            }
            let page = &p["reviewThreads"];
            for t in page["nodes"].as_array().into_iter().flatten() {
                let comments: Vec<Comment> = t["comments"]["nodes"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|c| !c["pullRequestReview"].is_null())
                    .map(|c| Comment {
                        id: c["id"].as_str().unwrap_or_default().into(),
                        author: c["author"]["login"].as_str().unwrap_or("ghost").into(),
                        body: c["body"].as_str().unwrap_or_default().into(),
                        created_at: c["createdAt"].as_str().unwrap_or_default().into(),
                        pending: c["pullRequestReview"]["state"] == "PENDING",
                    })
                    .collect();
                if comments.is_empty() {
                    continue;
                }
                out.threads.push(Thread {
                    id: t["id"].as_str().unwrap_or_default().into(),
                    path: t["path"].as_str().unwrap_or_default().into(),
                    line: t["line"].as_u64().map(|l| l as usize),
                    original_line: t["originalLine"].as_u64().map(|l| l as usize),
                    diff_side: if t["diffSide"] == "LEFT" { Side::Left } else { Side::Right },
                    is_file: t["subjectType"] == "FILE",
                    is_resolved: t["isResolved"].as_bool().unwrap_or(false),
                    is_outdated: t["isOutdated"].as_bool().unwrap_or(false),
                    comments,
                });
            }
            if page["pageInfo"]["hasNextPage"].as_bool() != Some(true) {
                break;
            }
            after = page["pageInfo"]["endCursor"].as_str().map(str::to_string);
        }
        Ok(out)
    }

    /// The posted review comments through REST, grouped into threads. GraphQL is the normal
    /// route; this is the fallback where it isn't available. It has no pending review, no
    /// resolved state and no viewed flags.
    pub fn get_threads_rest(&self, pr: &PrInfo) -> Result<ReviewThreads> {
        let mut comments = Vec::new();
        for page in 1..=30 {
            let batch = self.json(&format!("/repos/{}/{}/pulls/{}/comments?per_page=100&page={page}", pr.owner, pr.repo, pr.number))?;
            let items = batch.as_array().cloned().unwrap_or_default();
            let n = items.len();
            comments.extend(items);
            if n < 100 {
                break;
            }
        }
        let mut out = ReviewThreads { viewer_is_author: false, ..Default::default() };
        let mut index: HashMap<u64, usize> = HashMap::new();
        for c in comments {
            let comment = Comment {
                id: c["node_id"].as_str().unwrap_or_default().into(),
                author: c["user"]["login"].as_str().unwrap_or("ghost").into(),
                body: c["body"].as_str().unwrap_or_default().into(),
                created_at: c["created_at"].as_str().unwrap_or_default().into(),
                pending: false,
            };
            if let Some(&ix) = c["in_reply_to_id"].as_u64().and_then(|r| index.get(&r)) {
                out.threads[ix].comments.push(comment);
                if let Some(id) = c["id"].as_u64() {
                    index.insert(id, ix);
                }
                continue;
            }
            if let Some(id) = c["id"].as_u64() {
                index.insert(id, out.threads.len());
            }
            out.threads.push(Thread {
                id: String::new(),
                path: c["path"].as_str().unwrap_or_default().into(),
                line: c["line"].as_u64().map(|l| l as usize),
                original_line: c["original_line"].as_u64().map(|l| l as usize),
                diff_side: if c["side"] == "LEFT" { Side::Left } else { Side::Right },
                is_file: c["subject_type"] == "file",
                is_resolved: false,
                is_outdated: c["line"].is_null() && c["subject_type"] != "file",
                comments: vec![comment],
            });
        }
        Ok(out)
    }

    pub fn set_viewed(&self, pr: &PrInfo, path: &str, viewed: bool) -> Result<()> {
        let mutation = if viewed { "markFileAsViewed" } else { "unmarkFileAsViewed" };
        self.graphql(
            &format!("mutation($pr:ID!,$p:String!){{{mutation}(input:{{pullRequestId:$pr,path:$p}}){{clientMutationId}}}}"),
            json!({ "pr": pr.node_id, "p": path }),
        )?;
        Ok(())
    }

    /// Adds a comment to the viewer's pending review, starting one when there is none.
    /// Returns the pending review's id.
    pub fn add_pending_comment(&self, pr: &PrInfo, pending: Option<String>, t: &NewThread) -> Result<String> {
        let review_id = match pending {
            Some(id) => id,
            None => self.start_review(pr)?,
        };
        let mut input = json!({
            "pullRequestReviewId": review_id,
            "path": t.path,
            "body": t.body,
            "subjectType": if t.line.is_some() { "LINE" } else { "FILE" },
        });
        if let Some(line) = t.line {
            input["line"] = json!(line);
            input["side"] = json!(t.side.as_str());
            if let Some(start) = t.start_line {
                input["startLine"] = json!(start);
                input["startSide"] = json!(t.side.as_str());
            }
        }
        self.graphql(
            "mutation($input:AddPullRequestReviewThreadInput!){addPullRequestReviewThread(input:$input){thread{id}}}",
            json!({ "input": input }),
        )?;
        Ok(review_id)
    }

    /// Adds a reply to the viewer's pending review, starting one when there is none.
    pub fn add_pending_reply(&self, pr: &PrInfo, pending: Option<String>, thread_id: &str, body: &str) -> Result<String> {
        let review_id = match pending {
            Some(id) => id,
            None => self.start_review(pr)?,
        };
        self.graphql(
            "mutation($input:AddPullRequestReviewThreadReplyInput!){addPullRequestReviewThreadReply(input:$input){comment{id}}}",
            json!({ "input": { "pullRequestReviewId": review_id, "pullRequestReviewThreadId": thread_id, "body": body } }),
        )?;
        Ok(review_id)
    }

    pub fn set_resolved(&self, thread_id: &str, resolved: bool) -> Result<()> {
        let (mutation, input) = if resolved { ("resolveReviewThread", "ResolveReviewThreadInput") } else { ("unresolveReviewThread", "UnresolveReviewThreadInput") };
        self.graphql(
            &format!("mutation($input:{input}!){{{mutation}(input:$input){{thread{{id}}}}}}"),
            json!({ "input": { "threadId": thread_id } }),
        )?;
        Ok(())
    }

    fn start_review(&self, pr: &PrInfo) -> Result<String> {
        let data = self.graphql(
            "mutation($pr:ID!,$sha:GitObjectID!){addPullRequestReview(input:{pullRequestId:$pr,commitOID:$sha}){pullRequestReview{id}}}",
            json!({ "pr": pr.node_id, "sha": pr.head_sha }),
        )?;
        Ok(data["addPullRequestReview"]["pullRequestReview"]["id"].as_str().ok_or_else(|| anyhow!("no review id"))?.to_string())
    }

    pub fn submit_review(&self, pr: &PrInfo, pending: Option<&str>, event: ReviewEvent, body: &str) -> Result<()> {
        match pending {
            Some(id) => self.graphql(
                "mutation($id:ID!,$event:PullRequestReviewEvent!,$body:String){submitPullRequestReview(input:{pullRequestReviewId:$id,event:$event,body:$body}){pullRequestReview{url}}}",
                json!({ "id": id, "event": event.as_str(), "body": body }),
            )?,
            None => self.graphql(
                "mutation($pr:ID!,$sha:GitObjectID!,$event:PullRequestReviewEvent!,$body:String){addPullRequestReview(input:{pullRequestId:$pr,commitOID:$sha,event:$event,body:$body}){pullRequestReview{url}}}",
                json!({ "pr": pr.node_id, "sha": pr.head_sha, "event": event.as_str(), "body": body }),
            )?,
        };
        Ok(())
    }

    pub fn discard_review(&self, review_id: &str) -> Result<()> {
        self.graphql(
            "mutation($input:DeletePullRequestReviewInput!){deletePullRequestReview(input:$input){clientMutationId}}",
            json!({ "input": { "pullRequestReviewId": review_id } }),
        )?;
        Ok(())
    }
}

fn urlencode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Reads `owner/repo#123` or a pull request URL.
pub fn parse_pr_ref(s: &str) -> Option<(String, String, u64)> {
    let re = regex::Regex::new(r"(?:github\.com/)?([\w.-]+)/([\w.-]+)(?:#|/pull/)(\d+)").expect("valid regex");
    let c = re.captures(s)?;
    Some((c[1].to_string(), c[2].to_string(), c[3].parse().ok()?))
}
