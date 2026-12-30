import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Api,
  createGithubApi,
  directCommits,
  type GhResponse,
  parseGhResponse,
  pullRequests,
} from "./github.ts";

const start = new Date("2024-02-01T00:00:00Z");
const end = new Date("2024-03-01T00:00:00Z");
const repository = { full_name: "ifiokjr/example", private: false };

function response(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): GhResponse {
  return {
    status,
    headers: new Map(Object.entries(headers)),
    body: typeof body === "string" ? body : (JSON.stringify(body) ?? ""),
  };
}

test("gh responses parse status, headers and body from the included headers", () => {
  const parsed = parseGhResponse(
    'HTTP/2.0 403 Forbidden\r\nRetry-After: 7\r\nX-RateLimit-Remaining: 18\r\n\r\n{"message":"rate limit"}',
  );

  assert.equal(parsed.status, 403);
  assert.equal(parsed.headers.get("retry-after"), "7");
  assert.equal(parsed.headers.get("x-ratelimit-remaining"), "18");
  assert.equal(parsed.body, '{"message":"rate limit"}');
  assert.throws(() => parseGhResponse("not an HTTP response"), /HTTP headers/);
});

test("commit search requests are paced while other API calls are immediate", async () => {
  const sleeps: number[] = [];
  let current = 1_700_000_000_000;
  const api = createGithubApi({
    request: async () => response(200, { ok: true }),
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
      current += milliseconds;
    },
    now: () => current,
  });

  await api(["graphql", "-f", "query=query { viewer { login } }"]);
  await api(["search/commits", "page=1"]);
  await api(["search/commits", "page=2"]);
  await api(["graphql", "-f", "query=query { viewer { login } }"]);

  assert.deepEqual(sleeps, [15_000]);
});

test("secondary rate limits retry after one minute and succeed", async () => {
  const sleeps: number[] = [];
  let calls = 0;
  const api = createGithubApi({
    request: async () => {
      calls += 1;

      return calls === 1
        ? response(
            403,
            { message: "You have exceeded a secondary rate limit." },
            { "x-ratelimit-remaining": "18" },
          )
        : response(200, { ok: true });
    },
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
    },
    now: () => 1_700_000_000_000,
  });

  assert.deepEqual(await api(["graphql", "query=query {}"]), { ok: true });
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [60_000]);
});

test("rate limit retries honor Retry-After and primary reset headers", async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const retryAfter = createGithubApi({
    request: async () => {
      calls += 1;

      return calls === 1
        ? response(429, {}, { "retry-after": "7" })
        : response(200, { ok: true });
    },
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
    },
    now: () => 1_700_000_000_000,
  });

  await retryAfter(["graphql", "query=query {}"]);
  assert.deepEqual(sleeps, [8_000]);

  calls = 0;
  sleeps.length = 0;
  const reset = createGithubApi({
    request: async () => {
      calls += 1;

      return calls === 1
        ? response(
            403,
            { message: "API rate limit exceeded" },
            {
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": "1700000030",
            },
          )
        : response(200, { ok: true });
    },
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
    },
    now: () => 1_700_000_000_000,
  });

  await reset(["graphql", "query=query {}"]);
  assert.deepEqual(sleeps, [31_000]);
});

test("repeated secondary limits back off exponentially and omit response details", async () => {
  const sleeps: number[] = [];
  let calls = 0;
  const api = createGithubApi({
    request: async () => {
      calls += 1;

      return response(
        403,
        { message: "secondary rate limit for secret-owner/private" },
        { "x-ratelimit-remaining": "18" },
      );
    },
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
    },
    now: () => 1_700_000_000_000,
  });

  await assert.rejects(
    api([
      "graphql",
      'query=query { repository(owner:"secret-owner", name:"private") { id } }',
    ]),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /HTTP 403/);
      assert.match(error.message, /4 attempts/);
      assert.doesNotMatch(error.message, /secret-owner|private/);
      return true;
    },
  );
  assert.equal(calls, 4);
  assert.deepEqual(sleeps, [60_000, 120_000, 240_000]);
});

test("non-rate-limit HTTP errors fail immediately", async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const api = createGithubApi({
    request: async () => {
      calls += 1;
      return response(404, { message: "Not Found" });
    },
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
    },
    now: () => 1_700_000_000_000,
  });

  await assert.rejects(api(["graphql", "query=query {}"]), /HTTP 404/);
  assert.equal(calls, 1);
  assert.deepEqual(sleeps, []);
});

test("rate limits that need too long are rejected before waiting", async () => {
  const sleeps: number[] = [];
  const api = createGithubApi({
    request: async () =>
      response(
        403,
        { message: "API rate limit exceeded" },
        {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(1_700_000_000 + 20 * 60),
        },
      ),
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
    },
    now: () => 1_700_000_000_000,
  });

  await assert.rejects(api(["graphql", "query=query {}"]), /retry limit/);
  assert.deepEqual(sleeps, []);
});

test("date queries use one bounded qualifier, avoiding GitHub's repeated-qualifier OR semantics", async () => {
  await pullRequests(
    async (args) => {
      const search = args.find((argument) => argument.startsWith("search="));
      assert.equal(
        search,
        "search=is:pr author:ifiokjr created:2024-02-01T00:00:00Z..2024-02-29T23:59:59Z sort:created-asc",
      );

      return {
        data: {
          search: {
            issueCount: 0,
            nodes: [],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      };
    },
    "is:pr author:ifiokjr",
    start,
    end,
  );
});

test("PR commits are excluded and direct commits keep their repository visibility", async () => {
  const api: Api = async (args) =>
    args[0] === "search/commits"
      ? {
          total_count: 2,
          incomplete_results: false,
          items: [
            {
              sha: "a".repeat(40),
              commit: { committer: { date: "2024-02-02T12:00:00Z" } },
              repository,
            },
            {
              sha: "b".repeat(40),
              commit: { committer: { date: "2024-02-03T12:00:00Z" } },
              repository: { full_name: "secret-owner/private", private: true },
            },
          ],
        }
      : {
          data: {
            c0: { object: { associatedPullRequests: { totalCount: 1 } } },
            c1: { object: { associatedPullRequests: { totalCount: 0 } } },
          },
        };
  const direct = await directCommits(api, "author:ifiokjr", start, end);
  assert.equal(direct.length, 1);
  assert.equal(direct[0]?.id, `secret-owner/private:${"b".repeat(40)}`);
  assert.equal(direct[0]?.repository.isPrivate, true);
  assert.equal(direct[0]?.date.toISOString(), "2024-02-03T12:00:00.000Z");
});

test("missing associations and incomplete search results fail instead of counting zeros", async () => {
  const candidate = {
    total_count: 1,
    incomplete_results: false,
    items: [
      {
        sha: "a".repeat(40),
        commit: { committer: { date: "2024-02-02T12:00:00Z" } },
        repository,
      },
    ],
  };
  await assert.rejects(
    directCommits(
      async (args) => (args[0] === "search/commits" ? candidate : { data: {} }),
      "author:ifiokjr",
      start,
      end,
    ),
    /omitted commit association/,
  );
  await assert.rejects(
    directCommits(
      async () => ({ ...candidate, incomplete_results: true }),
      "author:ifiokjr",
      start,
      new Date("2024-02-01T01:00:00Z"),
    ),
    /remains incomplete/,
  );
  await assert.rejects(
    directCommits(
      async () => ({ ...candidate, items: [] }),
      "author:ifiokjr",
      start,
      end,
    ),
    /incomplete results/,
  );
});

test("searches over 1,000 PRs split into disjoint windows and paginate completely", async () => {
  const nodes = Array.from({ length: 1_001 }, (_, index) => ({
    id: `pr${index}`,
    createdAt: index < 600 ? "2024-02-02T12:00:00Z" : "2024-02-28T12:00:00Z",
    repository: { nameWithOwner: "ifiokjr/example", isPrivate: false },
  }));
  const api: Api = async (args) => {
    const search =
      args.find((argument) => argument.startsWith("search=")) ?? "";
    const from = search.match(/created:(\S+)\.\.(\S+)/)?.[1];
    const until = search.match(/created:(\S+)\.\.(\S+)/)?.[2];
    assert.ok(from && until);
    const filtered = nodes.filter(
      (node) =>
        new Date(node.createdAt) >= new Date(from) &&
        new Date(node.createdAt) <= new Date(until),
    );
    const cursor = Number(
      args.find((argument) => argument.startsWith("cursor="))?.slice(7) ?? 0,
    );
    const next = cursor + 100;

    return {
      data: {
        search: {
          issueCount: filtered.length,
          nodes: filtered.slice(cursor, next),
          pageInfo: {
            hasNextPage: next < filtered.length,
            endCursor: String(next),
          },
        },
      },
    };
  };
  const prs = await pullRequests(api, "is:pr author:ifiokjr", start, end);
  assert.equal(prs.length, 1_001);
  assert.equal(new Set(prs.map((pr) => pr.id)).size, 1_001);
});

test("incomplete commit searches use complete smaller windows and discard the partial payload", async () => {
  const candidates = [
    {
      sha: "a".repeat(40),
      commit: { committer: { date: "2024-02-02T12:00:00Z" } },
      repository,
    },
    {
      sha: "b".repeat(40),
      commit: { committer: { date: "2024-02-28T12:00:00Z" } },
      repository,
    },
  ];
  const api: Api = async (args) => {
    if (args[0] === "graphql") {
      return {
        data: {
          c0: { object: { associatedPullRequests: { totalCount: 0 } } },
          c1: { object: { associatedPullRequests: { totalCount: 0 } } },
        },
      };
    }

    const search = args.find((argument) => argument.startsWith("q=")) ?? "";
    const from = search.match(/committer-date:(\S+)\.\.(\S+)/)?.[1];
    const until = search.match(/committer-date:(\S+)\.\.(\S+)/)?.[2];
    assert.ok(from && until);
    const fullMonth =
      from === "2024-02-01T00:00:00Z" && until === "2024-02-29T23:59:59Z";
    const matching = candidates.filter(
      (item) =>
        new Date(item.commit.committer.date) >= new Date(from) &&
        new Date(item.commit.committer.date) <= new Date(until),
    );

    return {
      total_count: matching.length,
      incomplete_results: fullMonth,
      items: fullMonth ? matching.slice(0, 1) : matching,
    };
  };
  const direct = await directCommits(api, "author:ifiokjr", start, end);
  assert.equal(direct.length, 2);
  assert.equal(new Set(direct.map((item) => item.id)).size, 2);
});

test("responses outside the requested dates are rejected", async () => {
  await assert.rejects(
    directCommits(
      async () => ({
        total_count: 1,
        incomplete_results: false,
        items: [
          {
            sha: "a".repeat(40),
            commit: { committer: { date: "2023-01-01T12:00:00Z" } },
            repository,
          },
        ],
      }),
      "author:ifiokjr",
      start,
      end,
    ),
    /outside the requested time window/,
  );
});

test("partial PR payloads and stuck pagination fail visibly", async () => {
  await assert.rejects(
    pullRequests(
      async () => ({
        errors: [{ message: "partial failure" }],
        data: {
          search: {
            issueCount: 0,
            nodes: [],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      }),
      "is:pr",
      start,
      end,
    ),
  );
  await assert.rejects(
    pullRequests(
      async () => ({ errors: [{ message: "rate limited" }] }),
      "is:pr",
      start,
      end,
    ),
  );
  await assert.rejects(
    pullRequests(
      async () => ({
        data: {
          search: {
            issueCount: 1,
            nodes: [],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      }),
      "is:pr",
      start,
      end,
    ),
    /incomplete results/,
  );
  await assert.rejects(
    pullRequests(
      async () => ({
        data: {
          search: {
            issueCount: 1,
            nodes: [],
            pageInfo: { hasNextPage: true, endCursor: "same" },
          },
        },
      }),
      "is:pr",
      start,
      end,
    ),
    /invalid PR pagination/,
  );
});
