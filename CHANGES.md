Hollo changelog
===============

Version 0.10.0
--------------

To be released.

 -  Upgraded Fedify to 2.4.7.  This includes fixes for SSRF protection,
    WebFinger and NodeInfo lookups, outgoing activity delivery, embedded
    JSON-LD origin checks, and origin validation during backfill.
    [[GHSA-r48c-xx2h-fv4g], [GHSA-9pmv-w936-hj3f], [GHSA-64hq-2hgr-q4pm],
    [GHSA-fq5h-gjhp-g75x], [GHSA-r388-57j3-5fgp], [GHSA-x58x-xx7h-7rh4],
    [GHSA-h3jv-px69-2gpj]]

 -  Quotes awaiting [FEP-044f] approval now expose `quoteUrl` for compatibility
    with older software when the original public or unlisted post explicitly
    allows automatic approval for everyone.  The `quote` field and generated
    fallback still wait for approval.  Rejection or revocation removes the
    reference through an `Update`; failed rejection updates can be retried
    without changing the quote state or counts.  [[#602]]

 -  [FEP-044f] quote authorization now uses Fedify's
    *@fedify/interaction-controls* package to build and verify quote
    requests and authorizations and to evaluate local quote policies.
    Verification is stricter in a few cases:  [[#635], [#641]]

     -  Incoming `QuoteRequest` activities must have an `id` and an `actor`,
        and their quote post's `quote` and `quoteUrl` must point to the same
        post.  Invalid requests are ignored before the quote post is stored.
     -  An embedded quote post from another origin is fetched from its own
        server instead of being trusted.
     -  A `QuoteAuthorization` from an `Accept` or from a remote quote post is
        always fetched from its IRI.  Embedded authorization contents are not
        trusted.  The authorization must be hosted on the same origin as the
        quoted post's author.  If the authorization can't be fetched because
        of a temporary failure, the `Accept` is retried later.
     -  Outgoing `Accept` and `Reject` responses to quote requests now have
        explicit IDs and address the requester in `to`.

 -  Remote quotes without [FEP-044f] approval are now accepted when the local
    target is public or unlisted, allows automatic quotes by everyone
    (including the default policy), and neither account blocks the other.
    Accepted quotes have a local authorization and appear in quote counts
    and notifications.  Cached unauthorized quotes are reevaluated on later
    updates; there is no backfill.  Revoked quotes retain their state on
    updates for the same target, including remote targets.  [[#640], [#660]]

 -  Added WebP (`image/webp`) as an accepted format for profile avatar and
    banner image uploads.  Previously only JPEG, PNG, and GIF were accepted
    by both the Mastodon-compatible
    `PATCH /api/v1/accounts/update_credentials` endpoint and the admin
    account creation and editing forms, even though WebP is supported
    elsewhere in Hollo.  [[#524], [#526] by naskya\]

 -  Added [FEP-c0e0] `emojiReactions` collections to local ActivityPub
    `Note`, `Question`, and `Article` objects, exposing stored emoji
    reactions as paginated `EmojiReact` activities at
    `/@{username}/{id}/reactions`.

 -  Added support for importing [FEP-c0e0] `emojiReactions` collections
    from remote `Note`, `Question`, and `Article` objects when they are
    persisted.

 -  Changed local ActivityPub `Note`, `Question`, and `Article` objects to
    advertise paginated `replies` collections at
    `/@{username}/{id}/replies` instead of embedding replies inline.  The
    collections apply signed-fetch visibility rules so each requester sees
    only replies they are allowed to access.  [[#609]]

 -  Public profile pages now make moved accounts more obvious by showing the
    successor account at the top of the profile card and muting the old
    profile's visual treatment.

 -  Limited pending poll notification messages to 100 across the shared task
    queue, including delayed wakeups and retries. Repeated schedules coalesce,
    earlier wakeups take priority at the limit, and deferred work is recovered
    after expiry. Delayed poll schedules no longer allocate worker timers.
    [[#653], [#663]]

 -  Remote conversation backfill now reads [FEP-f228] `context` collections
    through *@fedify/backfill* before falling back to `replies`.  Collection
    aliases share durable jobs, and each seed's replies wait for the context
    result.  Backfill preserves existing posts, restores available parent
    links, and shares a per-attempt document-loader budget across traversal
    and persistence.  Set `REMOTE_REPLIES_SCRAPE_MAX_REQUESTS` to tune that
    budget (default: `200`).  [[#661], [#664]]

 -  Replaced the undocumented `SEONBI_URL` integration with the embedded
    [Gukhanmun] Node-API binding.  Set `GUKHANMUN` to a comma-separated list of
    locale patterns, such as `ko,ko-*`, to add hangul readings to hanja in
    matching local posts.  Patterns can contain `*` wildcards.  Posts with a
    `KP` region subtag use the North Korean conversion preset.  Select
    dictionaries in priority order with `GUKHANMUN_DICTS`; the default is
    `loanwords,opendict:general,opendict:dialect,stdict`.  `opendict` includes
    all categories; put `opendict:north-korean` first in the list for North
    Korean dictionary readings.  Seonbi's broader punctuation transformations
    are no longer applied.

 -  Added post-specific hanja readings for posts that match `GUKHANMUN`.
    Put `~[宮崎駿]: 미야자키 하야오` or `【宮崎駿】: 미야자키 하야오` on
    its own line after a blank line to use the reading throughout the post.
    Hollo keeps the definition in the editable source and hides it in the
    rendered post.  [[#719]]

 -  Replaced the archived MinIO images in the Docker Compose example with
    RustFS and the official AWS CLI image.  The setup continues to create a
    publicly readable bucket for media storage automatically.  Existing
    Compose installations can migrate their MinIO media with the provided
    migration overlay and verification command.  [[#549]]

 -  The admin dashboard's *Auth* page now lists the applications holding an
    OAuth access token for the instance, grouped by application, and lets you
    revoke a single token or every token belonging to an application.  Revoked
    tokens stop working immediately.  Revoking an application's tokens also
    revokes its pending authorization codes, so a code issued before the
    revocation can no longer be exchanged for a token.  Previously tokens never
    expired and only the client application itself could revoke them.

 -  The `scope` parameter of `POST /oauth/token` and `POST /oauth/authorize`
    now deduplicates the scopes it is given.  [RFC 6749] treats `scope` as a
    set, so this does not change which scopes a token carries; it only stops a
    request from recording the same scope arbitrarily many times.

 -  The `website` field of `POST /api/v1/apps` is now limited to 2,048
    characters.  The endpoint requires no authentication, and the value was
    previously stored unbounded and shown on the admin dashboard.

 -  Titles of incoming ActivityPub `Article` objects, such as posts from
    blogging platforms, are now preserved instead of being dropped.  The title
    is shown as a heading above the post body on Hollo's web pages, and
    Mastodon-compatible clients receive it as an `<h2>` heading prepended to
    the status `content`.  Articles received before this change get their
    titles when they are updated by their author or refreshed.  [[#646], [#650]]

 -  Import and cleanup jobs now run through a dedicated Fedify task queue,
    with bounded concurrency, durable retries, cancellation, and recovery
    after interrupted processing or failed dispatch.  Proxy-cache enumeration
    saves bounded batches without duplicating deletion items on retry.
    Stop older nodes before migrating, then deploy matching web and worker
    versions.  [[#636], [#637], [#645]]

 -  Remote replies scraping now runs through the shared Fedify task queue,
    including delayed retry wakeups.  Durable job and host records retain
    cooldown, request spacing, HTTP 429 backoff, and stale-attempt protection.
    Bounded recovery repairs missed enqueues and interrupted jobs.  Stop older
    nodes before upgrading and deploy compatible task definitions on all nodes.
    [[#636], [#638], [#648]]

 -  Poll expiry notifications now run as delayed Fedify tasks on the shared
    task queue.  Handlers reload the current expiry and recipients, preserving
    owner/poll deduplication and notification group counts.  Bounded recovery
    repairs missed schedules and advances through backlogs after downtime.
    Stop older nodes before upgrading and deploy compatible task definitions
    on all nodes.  [[#636], [#639], [#649]]

 -  Upgraded *@simplewebauthn/server* to 14.0.3 and
    *@simplewebauthn/browser* to 14.0.0, refreshing the vendored browser
    bundle to match.  The server release fixes two moderate-severity
    vulnerabilities in attestation certificate revocation handling, and version
    14 adds post-quantum ML-DSA passkey support on runtimes that provide the
    algorithms.  \[[GHSA-2g3p-m8c9-hhwh], [GHSA-j3h4-m3m2-7p7j]]

 -  Added an opt-in Model Context Protocol (MCP) endpoint at `/mcp`.  Set
    `MCP=true` to enable it and open **MCP** in the dashboard to issue or
    revoke manual access tokens or preregister an OAuth client.  Clients that
    publish a Client ID Metadata Document can connect without preregistration.
    Hollo accepts the public-client OAuth method advertised by ChatGPT.
    The tools can search public and unlisted posts and look up accounts and
    threads.  Separate permissions grant access to bookmarks and timelines.
    Optional permissions let clients read followers-only posts you can see
    and open direct messages by URL.  A separate permission lets clients read
    stored replies and ancestors when opening a direct message thread.  The
    tools cannot post, follow, or take
    other actions as you.  [[#707], [#708], [#711], [#712]]

    Set `MCP_OAUTH_ACCESS_TOKEN_TTL_SECONDS` to change the default
    one-hour lifetime of new MCP OAuth access tokens.  Clients that support
    refresh can stay connected across access-token expiry.  Choose the
    renewal window and maximum connection lifetime when authorizing, and
    disconnect individual OAuth connections from the dashboard.  The
    operator can cap new connections with `MCP_OAUTH_MAX_CONNECTION_TTL_DAYS`.

 -  Added `from:me` to search posts from the account you're signed in to.
    To search for posts by accounts with the username `me`, use `from:@me`.
    [[#702], [#703]]

 -  Added opt-in Markdown extensions for local posts.  Set
    `MARKDOWN_EXTENSIONS` to select footnotes, definition lists, subscripts,
    superscripts, highlights, ruby annotations, insertions, abbreviations,
    task lists, or math.  Existing posts retain their rendered content until
    explicitly edited.  Remote software may simplify the resulting HTML.
    [[#679], [#680]]

 -  Added support for importing custom emojis from Misskey packed emoji ZIP
    archives in the administration dashboard.  Configure either
    `EMOJI_IMPORT_FS_PATH` or `S3_EMOJI_IMPORT_BUCKET` to enable temporary
    archive storage.  Archive storage must be kept separate from public media
    storage.  The import limits default to 50 MiB
    (`EMOJI_IMPORT_MAX_ARCHIVE_BYTES`), 1,000 regular files (excluding
    `meta.json`, directories, and `__MACOSX/`)
    (`EMOJI_IMPORT_MAX_ENTRY_COUNT`), and 250 MiB extracted
    (`EMOJI_IMPORT_MAX_EXTRACTED_BYTES`).  [[#686], [#688] by nove-b\]

 -  Administrators can now change their login password on the dashboard's
    *Auth* page. Existing sign-ins and authorized apps stay active.
    [[#709], [#710]]

 -  Changed the HTTP server to avoid buffering entire uploads and incoming
    activities before handling them behind a reverse proxy.  Shutdown now waits
    for active HTTP requests alongside background workers within the existing
    30-second deadline.

    Responses now avoid creating a web stream for strings and byte buffers
    until one is needed.

    Static files now support conditional requests with `ETag` and
    `Last-Modified` validators.  Hidden files and symlinks pointing outside the
    configured storage directory are no longer served.

    Proxy mode now uses the first nonempty forwarded host and protocol in a
    comma-separated list, and ignores invalid forwarded hosts in favor of the
    original `Host` header.  Trusted proxies must overwrite client-supplied
    forwarded headers.  [[#672], [#673]]

 -  Fixed a worker crash when a remote server linked back to an earlier
    page of replies. Hollo now stops at the repeated page and keeps the
    replies it has already collected. [[#720], [#723]]

 -  Updated the Docker image to Node.js 26.12.1.

[GHSA-r48c-xx2h-fv4g]: https://github.com/fedify-dev/fedify/security/advisories/GHSA-r48c-xx2h-fv4g
[GHSA-9pmv-w936-hj3f]: https://github.com/fedify-dev/fedify/security/advisories/GHSA-9pmv-w936-hj3f
[GHSA-64hq-2hgr-q4pm]: https://github.com/fedify-dev/fedify/security/advisories/GHSA-64hq-2hgr-q4pm
[GHSA-fq5h-gjhp-g75x]: https://github.com/fedify-dev/fedify/security/advisories/GHSA-fq5h-gjhp-g75x
[GHSA-r388-57j3-5fgp]: https://github.com/fedify-dev/fedify/security/advisories/GHSA-r388-57j3-5fgp
[GHSA-x58x-xx7h-7rh4]: https://github.com/fedify-dev/fedify/security/advisories/GHSA-x58x-xx7h-7rh4
[GHSA-h3jv-px69-2gpj]: https://github.com/fedify-dev/fedify/security/advisories/GHSA-h3jv-px69-2gpj
[FEP-044f]: https://w3id.org/fep/044f
[FEP-c0e0]: https://w3id.org/fep/c0e0
[FEP-f228]: https://w3id.org/fep/f228
[Gukhanmun]: https://gukhanmun.org/
[RFC 6749]: https://datatracker.ietf.org/doc/html/rfc6749#section-3.3
[GHSA-2g3p-m8c9-hhwh]: https://github.com/MasterKale/SimpleWebAuthn/security/advisories/GHSA-2g3p-m8c9-hhwh
[GHSA-j3h4-m3m2-7p7j]: https://github.com/MasterKale/SimpleWebAuthn/security/advisories/GHSA-j3h4-m3m2-7p7j
[#524]: https://github.com/fedify-dev/hollo/issues/524
[#526]: https://github.com/fedify-dev/hollo/pull/526
[#549]: https://github.com/fedify-dev/hollo/issues/549
[#602]: https://github.com/fedify-dev/hollo/issues/602
[#609]: https://github.com/fedify-dev/hollo/issues/609
[#635]: https://github.com/fedify-dev/hollo/issues/635
[#636]: https://github.com/fedify-dev/hollo/issues/636
[#637]: https://github.com/fedify-dev/hollo/issues/637
[#638]: https://github.com/fedify-dev/hollo/issues/638
[#639]: https://github.com/fedify-dev/hollo/issues/639
[#640]: https://github.com/fedify-dev/hollo/issues/640
[#641]: https://github.com/fedify-dev/hollo/pull/641
[#645]: https://github.com/fedify-dev/hollo/pull/645
[#646]: https://github.com/fedify-dev/hollo/issues/646
[#648]: https://github.com/fedify-dev/hollo/pull/648
[#649]: https://github.com/fedify-dev/hollo/pull/649
[#650]: https://github.com/fedify-dev/hollo/pull/650
[#653]: https://github.com/fedify-dev/hollo/issues/653
[#660]: https://github.com/fedify-dev/hollo/pull/660
[#661]: https://github.com/fedify-dev/hollo/issues/661
[#663]: https://github.com/fedify-dev/hollo/pull/663
[#664]: https://github.com/fedify-dev/hollo/pull/664
[#672]: https://github.com/fedify-dev/hollo/issues/672
[#673]: https://github.com/fedify-dev/hollo/pull/673
[#679]: https://github.com/fedify-dev/hollo/issues/679
[#680]: https://github.com/fedify-dev/hollo/pull/680
[#686]: https://github.com/fedify-dev/hollo/issues/686
[#688]: https://github.com/fedify-dev/hollo/pull/688
[#702]: https://github.com/fedify-dev/hollo/issues/702
[#703]: https://github.com/fedify-dev/hollo/pull/703
[#707]: https://github.com/fedify-dev/hollo/issues/707
[#708]: https://github.com/fedify-dev/hollo/pull/708
[#709]: https://github.com/fedify-dev/hollo/issues/709
[#710]: https://github.com/fedify-dev/hollo/pull/710
[#711]: https://github.com/fedify-dev/hollo/pull/711
[#712]: https://github.com/fedify-dev/hollo/pull/712
[#719]: https://github.com/fedify-dev/hollo/pull/719
[#720]: https://github.com/fedify-dev/hollo/issues/720
[#723]: https://github.com/fedify-dev/hollo/pull/723


Version 0.9.27
--------------

Released on December 22, 2026.

 -  Fixed federated post deletions being rolled back when recalculating
    counts on related posts fails.  [[GHSA-j6pq-qhgg-5p4q]]

 -  Fixed a server-side request forgery (SSRF) vulnerability in remote post
    attachment downloads.  Hollo now validates and pins the destination
    address for the initial request and for each redirect.  If a download
    fails, Hollo skips that attachment and continues processing the post.
    [[GHSA-r5cc-8pc8-9529]]

 -  Save incoming direct replies from the verified author and notify local
    mentions when the parent lookup returns HTTP 401, 403, 404, or 410. Keep
    the parent IRI for reply filters, and store named replies with a body
    even when their title matches a poll choice.
    Keep cached timelines consistent when a reply target changes.
    Upgrading an existing database requires the [reply target IRI cutover].
    [[#713], [#714]]

 -  Fixed a security vulnerability in `/api/v2/search`. Search results now
    include only posts the authenticated account can view, including cached
    and remotely resolved results and quoted posts.
    [[GHSA-4h9w-hgj4-5q5q]]

 -  Fixed a security vulnerability in the status source API.  Source text
    and content warnings now follow the same visibility rules as status
    retrieval.  [[GHSA-4c2p-ggpg-c87w]]

 -  Upgraded Fedify to [2.2.22] to fix a security vulnerability in RFC 9421
    HTTP Message Signatures.  Fedify now rejects signatures that cover too
    little of the request and declines `Accept-Signature` challenges that
    ask for insufficient coverage.
    [[GHSA-hf54-gfqq-c65c]]

[GHSA-j6pq-qhgg-5p4q]: https://github.com/fedify-dev/hollo/security/advisories/GHSA-j6pq-qhgg-5p4q
[GHSA-r5cc-8pc8-9529]: https://github.com/fedify-dev/hollo/security/advisories/GHSA-r5cc-8pc8-9529
[reply target IRI cutover]: DEPLOYMENT.md#reply-target-iri-cutover
[GHSA-4h9w-hgj4-5q5q]: https://github.com/fedify-dev/hollo/security/advisories/GHSA-4h9w-hgj4-5q5q
[GHSA-4c2p-ggpg-c87w]: https://github.com/fedify-dev/hollo/security/advisories/GHSA-4c2p-ggpg-c87w
[2.2.22]: https://github.com/fedify-dev/fedify/releases/tag/2.2.22
[GHSA-hf54-gfqq-c65c]: https://github.com/fedify-dev/fedify/security/advisories/GHSA-hf54-gfqq-c65c
[#713]: https://github.com/fedify-dev/hollo/issues/713
[#714]: https://github.com/fedify-dev/hollo/pull/714


Version 0.9.26
--------------

Released on November 18, 2026.

 -  Fixed Unicode emoji reactions rejecting valid sequences such as `❤️`
    and `🏳️‍🌈`, while accepting multiple emoji or digits as one reaction.
    Bare forms such as `❤` are now normalized to `❤️` when adding and
    removing reactions, including federated reactions.  Previously stored
    reaction values remain removable even if they fail the new validation.
    [[#699], [#700]]

 -  Fixed stored cross-site scripting in web post rendering: remote post
    bodies and author display names are now sanitized or escaped, including
    replies, shared posts, and quoted posts already stored in the database.
    Custom emoji image URLs are also escaped to prevent HTML attribute
    injection.  [[GHSA-534j-mgxh-5pj3]]

 -  Fixed a security vulnerability where preview-card fetching for remote
    posts could access private-network addresses, including through redirects.
    Preview responses are now limited to 1 MiB after decompression.
    [[GHSA-wh53-vmw6-c48j]]

 -  Upgraded Fedify to [2.2.21], which includes four security fixes:

     -  WebFinger lookups now time out after 10 seconds, and actor handle
        resolution checks at most 100 candidates within a single 10-second
        deadline.  [[GHSA-9pmv-w936-hj3f]]
     -  Outgoing activity delivery attempts now time out after 30 seconds,
        including redirects and HTTP signature retries.  Timed-out attempts
        follow the configured retry schedule.  [[GHSA-fq5h-gjhp-g75x]]
     -  NodeInfo lookups now time out after 10 seconds by default and stop
        following redirect loops.  On Node.js, at most two system DNS
        lookups for NodeInfo can run at once.  [[GHSA-64hq-2hgr-q4pm]]
     -  Origin checks now also apply to embedded JSON-LD objects whose
        parent has no `id`.  [[GHSA-r388-57j3-5fgp]]

[GHSA-534j-mgxh-5pj3]: https://github.com/fedify-dev/hollo/security/advisories/GHSA-534j-mgxh-5pj3
[GHSA-wh53-vmw6-c48j]: https://github.com/fedify-dev/hollo/security/advisories/GHSA-wh53-vmw6-c48j
[2.2.21]: https://github.com/fedify-dev/fedify/releases/tag/2.2.21
[#699]: https://github.com/fedify-dev/hollo/issues/699
[#700]: https://github.com/fedify-dev/hollo/pull/700


Version 0.9.25
--------------

Released on October 24, 2026.

 -  Upgraded Fedify to 2.2.20 to address a security vulnerability in SSRF
    protection.  [[GHSA-r48c-xx2h-fv4g]]
 -  Updated the Docker image to Node.js 24.22.1, which fixes the
    \[October 2026 Node.js security vulnerabilities].
 -  Distrusted the [compromised eMudhra intermediate CAs] in
    the Docker image's system certificate store, following [Debian's fix].
    Updated the build tool mise to 2026.10.18, which also includes the
    certificate fix for its bundled npm backend.  The Node.js 24.22.1
    update also includes its own fix for the compromised intermediates.

[compromised eMudhra intermediate CAs]: https://emudhra.we-have-a-problem.com/
[Debian's fix]: https://bugs.debian.org/1151413


Version 0.9.24
--------------

Released on October 17, 2026.

 -  Fixed a security vulnerability where any authenticated user with the
    `write:statuses` scope could delete another local account's post or a
    cached remote post by its UUID and receive the deleted post's contents.
    Status deletion now requires the post to belong to the account associated
    with the access token.  [[GHSA-v2qh-w789-xxj6]]

[GHSA-v2qh-w789-xxj6]: https://github.com/fedify-dev/hollo/security/advisories/GHSA-v2qh-w789-xxj6


Version 0.9.23
--------------

Released on October 14, 2026.

 -  Upgraded Fedify to 2.2.19, which fixes two security vulnerabilities:
    inboxes accepting signed activities whose IDs had a different origin
    from their actors, which let any remote actor have forged objects
    trusted as if they came from another server and suppress the genuine
    activity with the same ID as a duplicate, and key ownership checks
    accepting a different actor's document when an actor ID redirected to
    or served it, which let an attacker whose actor document was reached
    through a victim's actor ID sign activities that passed authentication
    as the victim's.  Keys cached under the weaker ownership check are
    fetched and verified again after upgrading.
    [[GHSA-4qhx-hhwf-8685], [GHSA-8863-8468-7hq7]]

[GHSA-4qhx-hhwf-8685]: https://github.com/fedify-dev/fedify/security/advisories/GHSA-4qhx-hhwf-8685
[GHSA-8863-8468-7hq7]: https://github.com/fedify-dev/fedify/security/advisories/GHSA-8863-8468-7hq7


Version 0.9.22
--------------

Released on October 5, 2026.

 -  Fixed the language of remote posts not being stored when they were
    received from Mastodon, Hollo, or any other software that sends `content`
    together with `contentMap`.  [[#647], [#659]]

 -  Upgraded Fedify to 2.2.16, which normalizes BCP 47 extended language
    subtags before parsing language tags.  Language-tagged strings with tags
    like `zh-YUE`, which Mastodon uses for Cantonese, were previously dropped
    because `Intl.Locale` rejects them; they are now kept with the canonical
    tag (e.g., `yue`).  [[#647], [fedify-dev/fedify#1229], [#659]]

[fedify-dev/fedify#1229]: https://github.com/fedify-dev/fedify/issues/1229
[#647]: https://github.com/fedify-dev/hollo/issues/647
[#659]: https://github.com/fedify-dev/hollo/pull/659


Version 0.9.21
--------------

Released on October 1, 2026.

 -  Upgraded Fedify to 2.2.15, which fixes a security vulnerability where
    `Context.routeActivity()` authenticated the dereferenced activity but
    routed the caller's unauthenticated copy, so an attacker who knew the `id`
    of any dereferenceable activity could have the application's inbox
    listeners process an activity with that `id` but with an actor, object,
    and addressing of the attacker's choice, and the genuine activity could
    then be dropped as a duplicate.  The verified fetched document is now the
    one that gets queued, handed to listeners, and forwarded.
    [[GHSA-39gj-rchc-q5m3]]

 -  Fixed slow home, public, and list timeline queries on large databases by
    checking the shared post directly when filtering muted or blocked authors.
    [[#633], [#634]]

[GHSA-39gj-rchc-q5m3]: https://github.com/fedify-dev/fedify/security/advisories/GHSA-39gj-rchc-q5m3
[#633]: https://github.com/fedify-dev/hollo/issues/633
[#634]: https://github.com/fedify-dev/hollo/pull/634


Version 0.9.20
--------------

Released on September 30, 2026.

 -  Upgraded Fedify to 2.2.14, which fixes a security vulnerability where the
    remote document loaders followed unbounded chains of alternate document
    links, which could exhaust resources during remote key and document
    resolution.  Alternate links now share the 20-hop limit and loop detection
    with HTTP redirects, and preserve the caller's cancellation signal.
    [[GHSA-97w4-f4rq-mgqm]]

 -  Added indexes on the post foreign keys in `list_posts`, `timeline_posts`,
    `remote_reply_scrape_jobs`, `notifications`, and `notification_groups` to
    avoid full table scans during cascading post deletes.  On large
    installations, run these commands before upgrading to avoid blocking
    writes during the automatic migration.  Run each command separately,
    outside a transaction:

    ~~~~ sql
    CREATE INDEX CONCURRENTLY IF NOT EXISTS list_posts_post_id_index
      ON public.list_posts (post_id);
    CREATE INDEX CONCURRENTLY IF NOT EXISTS timeline_posts_post_id_index
      ON public.timeline_posts (post_id);
    CREATE INDEX CONCURRENTLY IF NOT EXISTS remote_reply_scrape_jobs_post_id_index
      ON public.remote_reply_scrape_jobs (post_id);
    CREATE INDEX CONCURRENTLY IF NOT EXISTS notifications_target_post_id_index
      ON public.notifications (target_post_id);
    CREATE INDEX CONCURRENTLY IF NOT EXISTS notification_groups_target_post_id_index
      ON public.notification_groups (target_post_id);
    ~~~~

    The migration reuses existing indexes with these names after checking
    their definitions and validity.  This includes indexes created for the
    workaround in [#624].  If a concurrent build fails or is interrupted,
    PostgreSQL can leave an invalid index behind.  Drop only the affected
    index with `DROP INDEX CONCURRENTLY public.<index_name>` and retry its
    creation command before upgrading.  An existing index with an unexpected
    definition also causes the migration to fail; inspect it before replacing
    it.  [[#624], [#626]]

[GHSA-97w4-f4rq-mgqm]: https://github.com/fedify-dev/fedify/security/advisories/GHSA-97w4-f4rq-mgqm
[#624]: https://github.com/fedify-dev/hollo/issues/624
[#626]: https://github.com/fedify-dev/hollo/pull/626


Version 0.9.19
--------------

Released on September 22, 2026.

 -  Upgraded Fedify to 2.2.13, which fixes three security vulnerabilities:
    unverified public key ownership that let any HTTP server have activities
    accepted as coming from any actor, unbounded reads of remote JSON
    documents (authenticated documents, NodeInfo responses, and inbox bodies)
    that could exhaust memory, and an SSRF flaw in outbound activity delivery
    where inbox URLs and redirects were not validated against private network
    addresses.  [[GHSA-q9f8-5hc7-898f], [GHSA-mc44-6cfg-2v6w],
    [GHSA-f59r-8gcj-68f2]]

[GHSA-q9f8-5hc7-898f]: https://github.com/fedify-dev/fedify/security/advisories/GHSA-q9f8-5hc7-898f
[GHSA-mc44-6cfg-2v6w]: https://github.com/fedify-dev/fedify/security/advisories/GHSA-mc44-6cfg-2v6w
[GHSA-f59r-8gcj-68f2]: https://github.com/fedify-dev/fedify/security/advisories/GHSA-f59r-8gcj-68f2


Version 0.9.18
--------------

Released on September 8, 2026.

 -  Fixed notifications from blocked accounts, and from accounts muted with
    notifications hidden, remaining visible in the notifications lists (both
    the v1 and v2 endpoints) after the block or mute was created.

    [[#608]]

[#608]: https://github.com/fedify-dev/hollo/issues/608


Version 0.9.17
--------------

Released on August 30, 2026.

 -  Fixed status URL searches timing out on installations with large posts
    tables by adding a partial hash index on `posts.url`.  On large
    installations, create the index before upgrading to avoid blocking writes
    during the automatic migration:

    ~~~~ sql
    CREATE INDEX CONCURRENTLY posts_url_index
    ON posts USING hash (url)
    WHERE url IS NOT NULL;
    ~~~~

    If this concurrent build fails or is interrupted, PostgreSQL can leave an
    invalid index behind.  Drop it and retry the command above before
    upgrading:

    ~~~~ sql
    DROP INDEX CONCURRENTLY IF EXISTS posts_url_index;
    ~~~~

    [[#596]]

[#596]: https://github.com/fedify-dev/hollo/issues/596


Version 0.9.16
--------------

Released on August 28, 2026.

 -  Fixed public profile pages downloading hundreds of CJK web font fragments
    when rendering multilingual timelines.  CJK text now uses
    language-specific system font stacks, while Inter and JetBrains Mono remain
    web fonts.


Version 0.9.15
--------------

Released on August 26, 2026.

 -  Added a partial hash index on `posts.quote_authorization_iri`, preventing
    federated `Delete` activities from repeatedly scanning the entire posts
    table while checking for revoked quote authorizations.  On large
    installations, create the index before upgrading to avoid blocking writes
    during the automatic migration:

    ~~~~ sql
    CREATE INDEX CONCURRENTLY
      posts_quote_authorization_iri_index
    ON posts USING hash (quote_authorization_iri)
    WHERE quote_authorization_iri IS NOT NULL;
    ~~~~

    If this concurrent build fails or is interrupted, PostgreSQL can leave an
    invalid index behind.  Drop it and retry the command above before
    upgrading:

    ~~~~ sql
    DROP INDEX CONCURRENTLY IF EXISTS
      posts_quote_authorization_iri_index;
    ~~~~

    [[#595]]

[#595]: https://github.com/fedify-dev/hollo/issues/595


Version 0.9.14
--------------

Released on August 26, 2026.

 -  Fixed boosts of poll posts copying the original post's poll reference.
    Existing boost rows are repaired, and the missing `posts.poll_id` unique
    constraint is now created.  This prevents poll notifications from being
    attributed to the boosting account and gives expired-poll queries the
    index they need.  [[#593]]

 -  Fixed Docker image builds failing during `pnpm install --frozen-lockfile`.
    Docker images now install the project-pinned pnpm version through mise
    instead of using Alpine Linux's floating pnpm package.

[#593]: https://github.com/fedify-dev/hollo/issues/593


Version 0.9.13
--------------

Released on August 23, 2026.

 -  Upgraded Fedify to 2.2.10, which fixes an SSRF vulnerability in
    authenticated document loaders where public document URLs could redirect
    signed requests to loopback, link-local, or private addresses.
    [[CVE-2026-77632]]

[CVE-2026-77632]: https://github.com/fedify-dev/fedify/security/advisories/GHSA-cxc3-7q96-6cpx


Version 0.9.12
--------------

Released on August 13, 2026.

 -  Fixed Docker image builds failing during `pnpm install --frozen-lockfile`.
    Docker images now install the project-pinned pnpm version through mise
    instead of using Alpine Linux's pnpm package, and pnpm has been upgraded
    to 11.21.0.


Version 0.9.11
--------------

Released on August 13, 2026.

 -  Fixed Mastodon API compatibility bugs that prevented clients such as
    SubwayTooter from adding or removing accounts from lists.  Following an
    already-followed account is now idempotent, and list membership endpoints
    accept Mastodon-style form and query parameters.  [[#563]]

[#563]: https://github.com/fedify-dev/hollo/issues/563


Version 0.9.10
--------------

Released on July 20, 2026.

 -  Fixed media attachments appearing in arbitrary order in the web UI,
    Mastodon API responses, and federated activities.  Hollo now preserves the
    order supplied by local clients and remote ActivityPub objects, and honors
    `media_ids` when editing a status.  [[#556]]

[#556]: https://github.com/fedify-dev/hollo/issues/556


Version 0.9.9
-------------

Released on July 19, 2026.

 -  Upgraded Fedify to 2.2.7 to fix a security vulnerability in NodeInfo
    lookups that could allow remote instances to make Hollo fetch non-public
    network destinations.  [[CVE-2026-62857]]

[CVE-2026-62857]: https://github.com/fedify-dev/fedify/security/advisories/GHSA-hqph-j65v-8cq5


Version 0.9.8
-------------

Released on July 11, 2026.

 -  Fixed a Mastodon API compatibility bug where accounts with *Make following
    list public* disabled could not view their own following list in clients.
    Authenticated account owners can now access their own following list while
    it remains hidden from everyone else.  [[#548]]

[#548]: https://github.com/fedify-dev/hollo/issues/548


Version 0.9.7
-------------

Released on July 9, 2026.

 -  Fixed a bug where locally-created quotes of remote posts that advertised
    an FEP-044f quote policy were marked as accepted immediately without
    first obtaining a `QuoteAuthorization`, causing third-party servers to see
    the quote as unapproved.  Hollo now keeps those quotes pending, sends a
    `QuoteRequest`, and publishes the `quoteAuthorization` property after the
    remote server accepts the request.  Remote posts without an FEP-044f quote
    policy are still treated as legacy quote targets and continue to publish
    the `quote` property without a `quoteAuthorization`.


Version 0.9.6
-------------

Released on July 3, 2026.

 -  Fixed a Mastodon API compatibility bug where editing a post through
    `PUT /api/v1/statuses/:id` ignored updated media attachment descriptions,
    causing alt text changes from clients like Phanpy and Moshidon to appear
    successful without being saved.  [[#538]]

[#538]: https://github.com/fedify-dev/hollo/issues/538


Version 0.9.5
-------------

Released on June 13, 2026.

 -  Fixed a bug where expired poll notifications appeared in
    `/api/v1/notifications` but not in the grouped
    `/api/v2/notifications` feed, which could leave Mastodon-compatible
    clients such as Phanpy showing a permanent unread notification badge.
    Poll notifications are now materialized into the `notifications` and
    `notification_groups` tables like other notification types, and existing
    expired polls are backfilled during migration.  [[#517]]

[#517]: https://github.com/fedify-dev/hollo/issues/517


Version 0.9.4
-------------

Released on June 4, 2026.

 -  Upgraded Fedify to 2.2.4 to address a security vulnerability in SSRF
    mitigation.  [[CVE-2026-50131]]

[CVE-2026-50131]: https://github.com/fedify-dev/fedify/security/advisories/GHSA-xw9q-2mv6-9fr8


Version 0.9.3
-------------

Released on June 3, 2026.

 -  Fixed a bug where some remote accounts' custom profile fields were rendered
    as per-character entries (field names `0`, `1`, `2`, … with one character
    of HTML in each value) in Mastodon API responses and on profile pages.
    The affected rows had their `field_htmls` (and potentially `emojis` or
    `fields`) stored as double-encoded JSON *strings* by an older Drizzle ORM
    version; a data migration repairs them, and new `CHECK` constraints
    enforce that these columns always hold JSON objects.  [[#504]]

[#504]: https://github.com/fedify-dev/hollo/issues/504


Version 0.9.2
-------------

Released on May 25, 2026.

 -  Fixed a bug where the media proxy returned `404 Not Found` for remote media
    whose upstream server labeled the payload as `application/octet-stream` or
    `binary/octet-stream` even though the bytes were valid image, video,
    or audio data.  The proxy now sniffs magic bytes to recover the real
    MIME type in these cases.  [[#498]]

[#498]: https://github.com/fedify-dev/hollo/issues/498


Version 0.9.1
-------------

Released on May 21, 2026.

 -  Upgraded Fedify to 2.2.3 to fix a security vulnerability in Linked Data
    Signature verification that could allow certain signed activities to be
    interpreted differently than intended.  [[CVE-2026-42462]]

[CVE-2026-42462]: https://github.com/fedify-dev/fedify/security/advisories/GHSA-9rfg-v8g9-9367


Version 0.9.0
-------------

Released on May 20, 2026.

 -  Upgraded Drizzle ORM to 1.0.0-rc.2 and migrated Hollo's relational
    query definitions to the new relations API.  This has no intended
    user-facing behavior changes, but the first migration after upgrading
    may need one extra database permission check.  Drizzle 1 upgrades its
    own migration log table, `drizzle.__drizzle_migrations`, by adding
    `name` and `applied_at` columns.  PostgreSQL only allows that `ALTER TABLE`
    when the migration is run by the table owner.

    If `pnpm run migrate` fails with
    `must be owner of table __drizzle_migrations`, first check which role
    owns Drizzle's migration log table:

    ~~~~ sql
    SELECT
      n.nspname AS schema,
      c.relname AS table_name,
      pg_get_userbyid(c.relowner) AS owner
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'drizzle'
      AND c.relname = '__drizzle_migrations';
    ~~~~

    If the owner is not the same role Hollo uses in `DATABASE_URL`, run
    the following SQL as the current table owner or a database admin,
    replacing `hollo` with your Hollo database user:

    ~~~~ sql
    ALTER SCHEMA drizzle OWNER TO hollo;
    ALTER TABLE drizzle.__drizzle_migrations OWNER TO hollo;
    ALTER SEQUENCE IF EXISTS drizzle.__drizzle_migrations_id_seq
      OWNER TO hollo;
    ~~~~

    Then run `pnpm run migrate` again with Hollo's normal `DATABASE_URL`.
    If your database provider does not allow ownership transfers, run this
    one migration once with the database role that already owns
    `drizzle.__drizzle_migrations`.

 -  Cancel running PostgreSQL queries when the corresponding `GET` or `HEAD`
    request is aborted, such as when a client disconnects or quickly switches
    away from a timeline column.  Hollo now tracks the underlying postgres.js
    query handles used by Drizzle and calls PostgreSQL cancellation for
    in-flight queries tied to the aborted read-only request.  This reduces
    wasted database work and helps keep the connection pool available under
    repeated client-side aborts.  The existing `statement_timeout`
    recommendation remains useful as a backstop for queries that cannot be tied
    to a safe HTTP request.

 -  Added passkey (WebAuthn) authentication.  The admin *Auth* page now
    has a “Passkeys” section for enrolling and managing passkeys, and
    the public login page presents a “Sign in with passkey” button
    (with the email/password form tucked behind a toggle) whenever at
    least one passkey is enrolled.  Both device-bound and synced
    (multi-device) passkeys are accepted.  A passkey on its own counts
    as multi-factor authentication, so a successful passkey sign-in is
    accepted in place of the TOTP step — the user is not asked for a
    one-time code in the same session.

    Hollo uses the *@simplewebauthn/server* library for verification
    and ships the matching browser helper as a static asset linked
    only from the auth and login pages.  Registration uses
    `residentKey: required` and `userVerification: required`, so every
    enrolled passkey is discoverable and tied to a biometric or PIN
    gesture.  Registration challenges are bound to the current login
    session with a server-enforced 5-minute TTL, and login challenges
    are stored in a single-use `passkey_login_challenges` table so a
    captured cookie + assertion pair can be redeemed at most once.  [[#487]]

 -  Added optional split-domain WebFinger support.  When the new
    `HANDLE_HOST` and `WEB_ORIGIN` environment variables are set,
    Hollo uses Fedify's `origin` configuration so that fediverse
    handles (e.g. `@alice@example.com`) and ActivityPub actor URIs
    (e.g. `https://ap.example.com/@alice`) can live on different
    domains.  The Mastodon-compatible `/api/v1/instance` and
    `/api/v2/instance` endpoints expose `HANDLE_HOST` as the instance
    domain when this is configured, so clients display the correct
    `@user@HANDLE_HOST` handle.  Both variables must be set together;
    setting only one is a startup error.  They must be configured
    *before* the first account is created — changing the handle
    domain after federation has begun breaks remote follow
    relationships; on startup Hollo logs a warning when the
    configured `HANDLE_HOST` does not match the existing account's
    stored handle.  Operators must also configure their reverse
    proxy on the handle domain to redirect `/.well-known/webfinger`
    to `WEB_ORIGIN`.  See the [Split-domain WebFinger guide].  [[#161], [#484]]

 -  Added a media proxy that re-serves remote avatars, headers, post
    attachments, custom emojis, and preview-card images from Hollo's own
    origin.  This sidesteps CORS configurations on remote object stores
    and prevents the visitor's browser from talking directly to the
    source server.  Controlled by a new `MEDIA_PROXY` environment
    variable with three levels:  [[#481], [#483], [#493]]

     -  `off` (default): the Mastodon API and web UI hand the original
        remote URL to clients, matching the historical behaviour.
     -  `proxy`: every remote media URL is rewritten to a signed
        `/proxy/<sig>/<b64url>` path served by Hollo itself.  The proxy
        runs SSRF checks on the upstream URL and on every redirect
        target, allows only image/video/audio Content-Types (image/svg+xml
        is explicitly blocked to avoid same-origin XSS), caps the body at
        32 MiB, and serves the response with
        `Cache-Control: public, max-age=2592000, immutable` and
        `X-Content-Type-Options: nosniff`.  No on-disk cache.
     -  `cache`: same URL rewriting, but the streamed body is persisted
        to the configured storage backend as `proxy/<sha256>.bin`, with
        a content-type sidecar alongside it at `proxy/<sha256>.json`.
        Subsequent requests skip the upstream fetch.  Remote actor avatars
        for accounts with an approved follow relationship to the local
        account are also prefetched into this same cache when the actor is
        stored or refreshed, so stale upstream avatar files can keep
        rendering after Hollo has seen them once.  The admin dashboard at
        */thumbnail\_cleanup* can purge the cache on demand.

    `MEDIA_PROXY` also accepts the Boolean synonyms `true`/`on`/`1`
    (as aliases for `proxy`) and `false`/`off`/`0` (as aliases for
    `off`).  Disk caching is opt-in only via the explicit `cache`
    value.

    Outbound federation is unaffected: Hollo still publishes the
    original remote URLs in ActivityPub `icon`, `image`, `attachment`,
    and emoji `Tag` references.

 -  Added a `REMOTE_MEDIA_THUMBNAILS` environment variable that controls
    whether Hollo downloads incoming remote attachments to generate a
    local WebP thumbnail.  Set to `off` to skip the upstream fetch and
    Sharp pipeline entirely, storing the remote URL itself as the
    thumbnail URL—useful in combination with `MEDIA_PROXY=proxy` or
    `cache` to free up the disk space the local thumbnails would
    otherwise occupy.  Defaults to `on` (the historical behavior).
    [[#481], [#483]]

 -  Added [FEP-044f] quote authorization and policy support on top of the
    Mastodon-compatible quote APIs.  [[#457], [#459], [#460]]

     -  Added persistent quote states for `pending`, `accepted`, `rejected`,
        `revoked`, and `unauthorized` quotes, plus quote target and
        authorization IRIs for federation.
     -  Hollo now enforces quote policy, quote target visibility, block
        relationships, follower-only quote permissions, and direct-message
        mention requirements when creating a quote through
        `POST /api/v1/statuses`.  Remote public posts without an advertised
        FEP-044f quote policy are treated as legacy quote targets and can be
        quoted without waiting for quote authorization.
     -  Implemented `quote_approval_policy` handling on status creation and
        editing, and added `PUT /api/v1/statuses/:id/interaction_policy` for
        updating a status' quote policy after publication.
     -  `quotes_count` now includes only accepted quotes and is updated when
        quotes are accepted, rejected, revoked, created, deleted, or received
        through federation.
     -  `GET /api/v1/statuses/:id/quotes` now lists only accepted quotes, and
        quote revocation keeps quote target metadata while removing the quote
        from accepted quote lists and counts.
     -  Published outbound FEP-044f `quote`, `quoteAuthorization`, and
        `interactionPolicy.canQuote` properties on ActivityPub objects, while
        keeping the legacy `quoteUrl` property for compatibility.
     -  Parsed inbound FEP-044f `quote` targets and quote approval policies
        from remote objects, including support for the legacy `quoteUrl`
        property.
     -  Added federation handling for `QuoteRequest`, `Accept(QuoteRequest)`,
        `Reject(QuoteRequest)`, and `Delete(QuoteAuthorization)`, allowing
        Hollo to request quote authorization from remote servers, accept or
        reject incoming quote requests, and revoke quotes when a remote quote
        authorization is deleted.
     -  Added dereferenceable local `QuoteAuthorization` ActivityPub objects
        for accepted quotes.

 -  Added custom field editing to the admin account creation and editing
    forms, allowing up to 10 label–value pairs per profile (beyond
    Mastodon's limit of 4).  Field values support Markdown and mention
    syntax.  The Mastodon-compatible
    `PATCH /api/v1/accounts/ update_credentials` endpoint now also accepts up
    to 10 custom fields via `fields_attributes[0]` through
    `fields_attributes[9]`.

 -  Added `LOG_FILE_FORMAT` environment variable to control the format of the
    log file set by `LOG_FILE`.  Valid values are `jsonl` (the default, JSON
    Lines format) and `logfmt` ([logfmt] format).

 -  Fixed preview card generation for remote posts whose content only links to
    mentioned accounts.  Hollo now excludes ActivityPub `Mention` targets from
    remote preview-card link detection even when the source server, such as
    NodeBB, emits plain profile links in the post HTML instead of links marked
    with a `mention` class.

 -  Fixed a bug in `PATCH /api/v1/accounts/update_credentials` where
    submitting any credential update (e.g. `display_name`) without
    `fields_attributes` would silently wipe all existing custom profile
    fields from the public profile, API responses, and federation output.

 -  Added an ActivityPub `quote-inline` fallback to the `content` of explicit
    quote posts created through the Mastodon API.  Software that does not
    support quote posts can now still show the quoted post permalink, while
    quote-aware software can hide the fallback paragraph by class name.

 -  Hid incoming `quote-inline` fallback paragraphs from Mastodon API status
    content and profile pages when Hollo can render the structured quoted
    post.  If the quoted post is unavailable, the fallback link remains
    visible so the quoted URL is not lost.

 -  Posts on the public profile and hashtag pages now render Open Graph link
    previews—a thumbnail (when `og:image` is set), the host name, the page
    title, and a short description—for each post that has a stored
    `preview_card`.  Posts with attached media or shown as quoted posts hide
    the preview to avoid visual clutter.  [[#458]]

 -  Refreshed the entire server-rendered front-end.  Hollo replaces Pico CSS
    with a new design system documented in _DESIGN.md_ and styled through
    UnoCSS (Wind4, Icons, Typography, and Web Fonts presets).  [[#458]]

     -  The design language is achromatic by default; each account owner's
        *theme color* tints the profile, post, hashtag, and owner-specific
        dashboard pages through `--theme-50` through `--theme-950` CSS
        variables injected on `<html>`.
     -  Web Fonts are loaded from bunny.net: Inter for Latin, Noto Sans
        KR/JP/SC for CJK, and JetBrains Mono for code.  Lucide icons
        replace ad-hoc iconography.
     -  Every public and dashboard page was rebuilt: login, setup, OTP, the
        public home, account profiles, single post permalinks, the hashtag
        stream, the account list and editor, custom emojis, federation,
        thumbnail cleanup, the OAuth consent screen, and the dashboard
        auth (2FA) panel.
     -  Posts render their bodies as `prose` markdown with brand-colored
        links, attached media as a two-column grid, polls as brand-tinted
        bars, quoted posts as an inset card, and link previews as a
        media-object card.  The single-post permalink page additionally
        enlarges the focal post.
     -  Forms share a small set of primitives (`Field`, `TextField`,
        `TextareaField`, `SelectField`, `CheckboxField`, `FieldSection`,
        and `SubmitButton`) that the auth, account, emoji, federation,
        thumbnail cleanup, and migrate forms all use.  The theme color
        picker on the account form is a 20-swatch grid; the username
        field is bracketed by `@` and `@host` chips so the resulting
        fediverse handle is obvious.
     -  Dark mode follows `prefers-color-scheme: dark` automatically, with
        primary buttons stepping from `brand-600` to `brand-700` so they
        don't dominate dark surfaces.  Text selection adopts the active
        brand color.
     -  Hollo's logos are self-hosted from `/public/` instead of being
        fetched from jsDelivr.  The 22 Pico-generated _\*.min.css_ files
        are removed; UnoCSS emits a single _src/public/uno.css_ whose
        URL is cache-busted by file mtime.

 -  Added public *Followers* and *Following* pages on profile screens, with
    pagination (100 entries per page) and a substring search filter over
    display name and handle.  The followers list is always public.  The
    following list is gated by a new per-account setting, *Make following
    list public* (off by default); when off, the page returns *404 Not
    Found*, the corresponding ActivityPub `following` collection is hidden
    from federation, and the Mastodon-compatible
    `GET /api/v1/accounts/:id/following` endpoint returns an empty array.
    The toggle also round-trips through `PATCH update_credentials` as
    `hide_collections`. [[#491]]

 -  Added public reaction list pages anchored to each local post:
    `/@:handle/:id/likes` lists the accounts that liked the post,
    `/@:handle/:id/shares` lists the accounts that boosted it,
    `/@:handle/:id/reactions/:emoji` lists the accounts that reacted with
    a specific emoji, and `/@:handle/:id/quotes` lists the posts that
    quote it.  Each page features the original post above the list.  On
    the profile feed and post permalink page, the per-post like, share,
    quote, and reaction-emoji indicators now link into these pages for
    local posts; remote posts continue to display the counts as plain
    text.  [[#490]]

 -  Added avatar and header image upload to the admin account creation and
    editing forms, with drag-and-drop support and in-page image preview.
    Files are stored using the same storage backend as the Mastodon-compatible
    API (`PATCH /api/v1/accounts/update_credentials`).

 -  Search queries on account handles, names, and post content now use
    PostgreSQL trigram indexes via the *pg\_trgm* extension, improving
    `ILIKE` search performance.  The `pg_trgm` extension is enabled
    automatically when the migration is applied.

 -  Fixed a performance bug on the account edit page where saving an account
    always triggered a network lookup of [@hollo@hollo.social] regardless of
    whether the “Receive Hollo news” setting had actually changed.  The lookup
    now only happens when the news-following state genuinely changes.

 -  Improved the performance of authenticated API requests by replacing the
    complex multi-table JOIN query in the `tokenRequired` middleware with a
    lightweight single-table lookup.  Account owner data is now fetched on
    demand only by routes that actually need it, and requests that fail scope
    validation no longer touch the accounts table at all.  [[#127], [#467]]

 -  Fixed a bug where incoming ActivityPub posts with timestamps more than
    12 hours in the future were accepted and stuck to the top of the
    federated timeline, enabling timeline manipulation via forged timestamps.
    Such posts are now silently ignored.  [[#67], [#466]]

 -  Fixed a crash when persisting ActivityPub posts with a `published` date
    before the Unix epoch (January 1, 1970), which caused `uuidv7()` to
    receive a negative timestamp.  [[#67], [#466]]

 -  Fixed `min_id` handling on `GET /api/v1/timelines/public`,
    `GET /api/v1/timelines/home`, `GET /api/v1/timelines/list/:list_id`, and
    `GET /api/v1/timelines/tag/:hashtag` to follow Mastodon's pagination
    semantics: `min_id` now returns the posts *immediately* newer than the
    cursor (rather than the most recent posts above it), so gap-loading
    clients such as SubwayTooter can converge on arbitrarily large gaps.
    `since_id` is now honoured on these endpoints as well, and `min_id`
    takes precedence when both are supplied.  Timeline responses also
    include a `rel="prev"` entry in the `Link` header alongside the existing
    `rel="next"` entry, and keep `rel="next"` even when a bounded gap page
    returns fewer statuses than the requested `limit`, so clients no longer
    have to guess which cursor parameter to use or stop walking partial gaps.
    [[#479], [#482], [#492]]

 -  Optimized Mastodon-compatible timeline loading after the Drizzle ORM
    upgrade.  Home, list, public, and hashtag timelines now use a smaller
    relation graph that avoids fetching columns and nested relations that are
    not needed for timeline status serialization.  They also fetch matching
    post IDs first, then hydrate only those posts with the timeline status
    projection, so empty cursor checks and heavily filtered timelines avoid
    running the relation-heavy query at all.  The ID selection and hydration
    run in the same read-only repeatable-read snapshot, preserving timeline
    eligibility consistency while reducing the size and cost of the SQL
    generated for large timelines, especially list timelines on instances
    with many stored posts, without changing the API response format.  Timeline
    `limit` query parameters are now capped at 1000 to keep these queries
    bounded even when clients request unusually large pages.

 -  Fixed a performance bug that caused profile page queries to take
    hundreds of seconds on a cold PostgreSQL buffer cache and trigger a
    thundering herd that exhausted the connection pool.  Two root
    causes:  [[#489]]

     -  `posts.actor_id` had no composite index with `published`, so
        timeline queries that `ORDER BY published DESC` performed a
        full sort of all matching rows.  A B-tree index on
        `(actor_id, published)` is now created by migration.
     -  Every API response that fetches a list of posts used a lateral
        join to eagerly load all direct replies for each post, even
        though only the denormalized `replies_count` counter is actually
        used in the Mastodon API serialization.  The lateral join is
        removed from all list-context queries (`getPostRelations`,
        timelines, notifications, outbox, etc.).  The ActivityPub
        object serializer now also uses `replies_count` for the
        `replies` collection `totalItems` instead of reloading every
        reply.  Single-post views (the public post permalink page) still
        fetch replies but are now capped at 20 per request.

 -  Fixed a performance bug where the NodeInfo endpoint performed a
    sequential scan of the entire `posts` table on every request because
    `posts.updated` had no index.  On large instances (e.g. 4 M rows /
    13 GB) this took 15–20 seconds per query; since NodeInfo is polled
    frequently (Caddy health checks, remote servers), the slow queries
    piled up and could exhaust the connection pool.  A B-tree index on
    `posts.updated` is now created by migration.  [[#488]]

 -  Further optimized the NodeInfo endpoint with three changes that
    together reduce a previously 42-second query to a handful of
    milliseconds:

     -  Rewrote the `activeMonth` and `activeHalfyear` queries from
        a `RIGHT JOIN` + `countDistinct` (full scan of all posts) to
        an `EXISTS` semi-join that performs at most one index lookup
        per local account owner.
     -  Added a composite B-tree index on `(actor_id, updated)` to
        support the `EXISTS` subquery without heap fetches.
     -  Added a 5-minute in-process TTL cache on the NodeInfo
        dispatcher so repeated polls by external directories and
        health checkers no longer hit the database at all.

 -  Optimized the `GET /api/v2/instance` endpoint.  The `languages` field was
    previously computed by a full scan of the `posts` table on every request.
    A new partial composite index `posts_actor_id_language_index` on
    `(actor_id, language) WHERE language IS NOT NULL` turns this into an
    Index-Only Scan, and a 5-minute in-process response cache absorbs
    repeated calls so the database is queried at most once per 5 minutes.

 -  Improved hashtag timeline and featured tag performance by adding a GIN
    index on `posts.tags`.  All `?` and `?|` operator lookups on the tags
    column (hashtag timeline, featured tag counts, profile hashtag filters,
    and tag pages) previously caused a full sequential scan of the 4 M+ row
    `posts` table, taking several seconds even on a warm cache.  The new
    index cuts these to index lookups.

 -  The `TIMELINE_INBOXES` feature flag, introduced in Hollo 0.4.0, now
    defaults to `true`.  Set it to `false` explicitly to opt out.  The flag
    will be removed entirely in Hollo 1.0.0, when timeline inbox mode will
    be the only supported behavior.

 -  Upgraded Fedify to 2.2.2.

 -  Added Traditional Chinese (繁體中文; `zh-TW`) documentation.

[Split-domain WebFinger guide]: https://docs.hollo.social/install/split-domain/
[logfmt]: https://brandur.org/logfmt
[@hollo@hollo.social]: https://hollo.social/@hollo
[#67]: https://github.com/fedify-dev/hollo/issues/67
[#127]: https://github.com/fedify-dev/hollo/issues/127
[#161]: https://github.com/fedify-dev/hollo/issues/161
[#457]: https://github.com/fedify-dev/hollo/pull/457
[#458]: https://github.com/fedify-dev/hollo/pull/458
[#459]: https://github.com/fedify-dev/hollo/pull/459
[#460]: https://github.com/fedify-dev/hollo/pull/460
[#466]: https://github.com/fedify-dev/hollo/pull/466
[#467]: https://github.com/fedify-dev/hollo/pull/467
[#479]: https://github.com/fedify-dev/hollo/issues/479
[#481]: https://github.com/fedify-dev/hollo/issues/481
[#482]: https://github.com/fedify-dev/hollo/pull/482
[#483]: https://github.com/fedify-dev/hollo/pull/483
[#484]: https://github.com/fedify-dev/hollo/pull/484
[#487]: https://github.com/fedify-dev/hollo/pull/487
[#488]: https://github.com/fedify-dev/hollo/issues/488
[#489]: https://github.com/fedify-dev/hollo/issues/489
[#490]: https://github.com/fedify-dev/hollo/pull/490
[#491]: https://github.com/fedify-dev/hollo/pull/491
[#492]: https://github.com/fedify-dev/hollo/issues/492
[#493]: https://github.com/fedify-dev/hollo/pull/493


Version 0.8.19
--------------

Released on December 22, 2026.

 -  Fixed federated post deletions being rolled back when recalculating
    counts on related posts fails.  [[GHSA-j6pq-qhgg-5p4q]]

 -  Fixed a server-side request forgery (SSRF) vulnerability in remote post
    attachment downloads.  Hollo now validates and pins the destination
    address for the initial request and for each redirect.  If a download
    fails, Hollo skips that attachment and continues processing the post.
    [[GHSA-r5cc-8pc8-9529]]

 -  Save incoming direct replies from the verified author and notify local
    mentions when the parent lookup returns HTTP 401, 403, 404, or 410. Keep
    the parent IRI for reply filters, and store named replies with a body
    even when their title matches a poll choice.
    Keep cached timelines consistent when a reply target changes.
    Upgrading an existing database requires the [reply target IRI cutover].
    [[#713], [#714]]

 -  Fixed a security vulnerability in `/api/v2/search`. Search results now
    include only posts the authenticated account can view, including cached
    and remotely resolved results and quoted posts.
    [[GHSA-4h9w-hgj4-5q5q]]

 -  Fixed a security vulnerability in the status source API.  Source text
    and content warnings now follow the same visibility rules as status
    retrieval.  [[GHSA-4c2p-ggpg-c87w]]

 -  Upgraded Fedify to [2.1.33] to fix a security vulnerability in RFC 9421
    HTTP Message Signatures.  Fedify now rejects signatures that cover too
    little of the request and declines `Accept-Signature` challenges that
    ask for insufficient coverage.
    [[GHSA-hf54-gfqq-c65c]]

[2.1.33]: https://github.com/fedify-dev/fedify/releases/tag/2.1.33


Version 0.8.18
--------------

Released on November 18, 2026.

 -  Fixed Unicode emoji reactions rejecting valid sequences such as `❤️`
    and `🏳️‍🌈`, while accepting multiple emoji or digits as one reaction.
    Bare forms such as `❤` are now normalized to `❤️` when adding and
    removing reactions, including federated reactions.  Previously stored
    reaction values remain removable even if they fail the new validation.
    [[#699], [#700]]

 -  Fixed stored cross-site scripting in web post rendering: remote post
    bodies and author display names are now sanitized or escaped, including
    replies, shared posts, and quoted posts already stored in the database.
    Custom emoji image URLs are also escaped to prevent HTML attribute
    injection.  [[GHSA-534j-mgxh-5pj3]]

 -  Fixed a security vulnerability where preview-card fetching for remote
    posts could access private-network addresses, including through redirects.
    Preview responses are now limited to 1 MiB after decompression.
    [[GHSA-wh53-vmw6-c48j]]

 -  Upgraded Fedify to [2.1.32], which includes four security fixes:

     -  WebFinger lookups now time out after 10 seconds, and actor handle
        resolution checks at most 100 candidates within a single 10-second
        deadline.  [[GHSA-9pmv-w936-hj3f]]
     -  Outgoing activity delivery attempts now time out after 30 seconds,
        including redirects and HTTP signature retries.  Timed-out attempts
        follow the configured retry schedule.  [[GHSA-fq5h-gjhp-g75x]]
     -  NodeInfo lookups now time out after 10 seconds by default and stop
        following redirect loops.  On Node.js, at most two system DNS
        lookups for NodeInfo can run at once.  [[GHSA-64hq-2hgr-q4pm]]
     -  Origin checks now also apply to embedded JSON-LD objects whose
        parent has no `id`.  [[GHSA-r388-57j3-5fgp]]

[2.1.32]: https://github.com/fedify-dev/fedify/releases/tag/2.1.32


Version 0.8.17
--------------

Released on October 24, 2026.

 -  Upgraded Fedify to 2.1.31 to address a security vulnerability in SSRF
    protection.  [[GHSA-r48c-xx2h-fv4g]]
 -  Updated the Docker image to Node.js 24.22.1, which fixes the
    \[October 2026 Node.js security vulnerabilities].
 -  Distrusted the [compromised eMudhra intermediate CAs] in
    the Docker image's system certificate store, following [Debian's fix].
    Updated the build tool mise to 2026.10.18, which also includes the
    certificate fix for its bundled npm backend.  The Node.js 24.22.1
    update also includes its own fix for the compromised intermediates.


Version 0.8.16
--------------

Released on October 17, 2026.

 -  Fixed a security vulnerability where any authenticated user with the
    `write:statuses` scope could delete another local account's post or a
    cached remote post by its UUID and receive the deleted post's contents.
    Status deletion now requires the post to belong to the account associated
    with the access token.  [[GHSA-v2qh-w789-xxj6]]


Version 0.8.15
--------------

Released on October 14, 2026.

 -  Upgraded Fedify to 2.1.30, which fixes two security vulnerabilities:
    inboxes accepting signed activities whose IDs had a different origin
    from their actors, which let any remote actor have forged objects
    trusted as if they came from another server and suppress the genuine
    activity with the same ID as a duplicate, and key ownership checks
    accepting a different actor's document when an actor ID redirected to
    or served it, which let an attacker whose actor document was reached
    through a victim's actor ID sign activities that passed authentication
    as the victim's.  Keys cached under the weaker ownership check are
    fetched and verified again after upgrading.
    [[GHSA-4qhx-hhwf-8685], [GHSA-8863-8468-7hq7]]


Version 0.8.14
--------------

Released on October 1, 2026.

 -  Upgraded Fedify to 2.1.26, which fixes a security vulnerability where
    `Context.routeActivity()` authenticated the dereferenced activity but
    routed the caller's unauthenticated copy, so an attacker who knew the `id`
    of any dereferenceable activity could have the application's inbox
    listeners process an activity with that `id` but with an actor, object,
    and addressing of the attacker's choice, and the genuine activity could
    then be dropped as a duplicate.  The verified fetched document is now the
    one that gets queued, handed to listeners, and forwarded.
    [[GHSA-39gj-rchc-q5m3]]


Version 0.8.13
--------------

Released on September 30, 2026.

 -  Upgraded Fedify to 2.1.25, which fixes a security vulnerability where the
    remote document loaders followed unbounded chains of alternate document
    links, which could exhaust resources during remote key and document
    resolution.  Alternate links now share the 20-hop limit and loop detection
    with HTTP redirects, and preserve the caller's cancellation signal.
    [[GHSA-97w4-f4rq-mgqm]]


Version 0.8.12
--------------

Released on September 22, 2026.

 -  Upgraded Fedify to 2.1.24, which fixes three security vulnerabilities:
    unverified public key ownership that let any HTTP server have activities
    accepted as coming from any actor, unbounded reads of remote JSON
    documents (authenticated documents, NodeInfo responses, and inbox bodies)
    that could exhaust memory, and an SSRF flaw in outbound activity delivery
    where inbox URLs and redirects were not validated against private network
    addresses.  [[GHSA-q9f8-5hc7-898f], [GHSA-mc44-6cfg-2v6w],
    [GHSA-f59r-8gcj-68f2]]


Version 0.8.11
--------------

Released on August 23, 2026.

 -  Fixed Docker image builds failing during `pnpm install --frozen-lockfile`.
    Docker images now install the project-pinned pnpm version through mise
    instead of using Alpine Linux's floating pnpm package.


Version 0.8.10
--------------

Released on August 22, 2026.

 -  Upgraded Fedify to 2.1.21, which fixes an SSRF vulnerability in
    authenticated document loaders where public document URLs could redirect
    signed requests to loopback, link-local, or private addresses.
    [[CVE-2026-77632]]


Version 0.8.9
-------------

Released on July 19, 2026.

 -  Upgraded Fedify to 2.1.18 to fix a security vulnerability in NodeInfo
    lookups that could allow remote instances to make Hollo fetch non-public
    network destinations.  [[CVE-2026-62857]]


Version 0.8.8
-------------

Released on July 3, 2026.

 -  Fixed a Mastodon API compatibility bug where editing a post through
    `PUT /api/v1/statuses/:id` ignored updated media attachment descriptions,
    causing alt text changes from clients like Phanpy and Moshidon to appear
    successful without being saved.  [[#538]]


Version 0.8.7
-------------

Released on June 4, 2026.

 -  Upgraded Fedify to 2.1.15 to address a security vulnerability in SSRF
    mitigation.  [[CVE-2026-50131]]


Version 0.8.6
-------------

Released on May 21, 2026.

 -  Upgraded Fedify to 2.1.14 to fix a security vulnerability in Linked Data
    Signature verification that could allow certain signed activities to be
    interpreted differently than intended.  [[CVE-2026-42462]]


Version 0.8.5
-------------

Released on May 19, 2026.

 -  Fixed a security vulnerability where any federated actor could send a
    `Delete` activity to remove cached remote posts authored by any other
    actor, because the inbox handler matched only on the post IRI without
    verifying the deleter's identity.  `Delete` activities are now ignored
    unless the actor's origin matches the post author's origin.

 -  Fixed a security vulnerability where an `Update` activity could overwrite
    or first-materialize a remote post under another instance's authority.
    The inbox handler now refuses an `Update` whose actor origin does not
    match the embedded object's `id` origin.

 -  Fixed a security vulnerability where an `Announce` activity from a
    different origin than the announced object could first-materialize a
    cached post from attacker-controlled embedded content, masquerading
    as another actor's post.  Cross-origin announces of previously unknown
    objects are now re-fetched from the canonical URL before being
    persisted, and the embedded body is no longer trusted to overwrite a
    post that is already known locally.

    As a deliberate trade-off, a cross-origin `Announce` of a previously
    unknown post is dropped when the canonical origin is unreachable
    (down, rate-limiting, or rejecting Hollo's signed fetch).  Honoring
    the embedded body in that case would re-introduce the masquerade
    vector that this change closes—an attacker can always craft an
    embedded object whose `id` and `attributedTo` agree on a victim
    origin, so the only safe source for the canonical content is the
    canonical origin itself.  In practice this affects relay-mediated
    boosts and cross-instance reposts when the source instance is
    temporarily offline; locally cached posts and same-origin announces
    are unaffected.

 -  The login and OTP session cookies are now set with `HttpOnly`,
    `SameSite=Lax`, and (over HTTPS) `Secure`.  Previously these cookies
    were set without explicit attributes, so a single reflected XSS could
    exfiltrate the session and cross-site POSTs could forge admin
    actions.

 -  Hono's CSRF middleware is now applied to every cookie-authenticated
    web route (`/login`, `/login/otp`, `/logout`, `/setup`, `/auth`,
    `/accounts`, `/emojis`, `/federation`) and to `POST /oauth/authorize`.
    Without this, a malicious page could submit a hidden cross-site form
    to trigger state-changing actions (disable 2FA, delete an account,
    silently authorize an OAuth app, etc.) on behalf of a logged-in
    admin.  `/oauth/token`, `/oauth/revoke`, `/oauth/userinfo`, and the
    `/api/*` namespace continue to authenticate with client credentials
    or bearer tokens and are intentionally not affected.

 -  The application error handler now returns the response carried by
    `HTTPException` instead of rethrowing it as a generic 500.  Without
    this, middleware that signals refusal by throwing
    `HTTPException(403, …)` (the new CSRF middleware, among others)
    would have surfaced as opaque 500 responses to clients.

 -  Incoming `Follow`, `Like`, `EmojiReact`, and `Announce` activities
    from a blocked actor are now silently dropped.  Previously a block
    only flipped auto-approval on incoming follow requests and did
    nothing for protected accounts, likes, reactions, or
    announcements—a blocker still saw notifications and timeline
    entries from the actor they had blocked.

 -  Pinned the transitive `fast-xml-parser` dependency (carried in via
    the AWS SDK that backs S3 storage) using `pnpm.overrides`.  v4
    consumers now resolve to `^4.5.5` (fixing the critical entity-
    encoding bypass and several high-severity parser issues) and v5
    consumers resolve to `^5.7.0`.  Each AWS SDK is kept on its
    expected major version to preserve API compatibility; the single
    remaining “XMLBuilder unescaped delimiter” moderate advisory is
    only patched on v5.7.0+ and is not addressed here because forcing
    AWS SDK v4 consumers onto fast-xml-parser v5 would risk runtime
    regressions on S3 deployments.

 -  Hollo now warns at startup whenever `LOG_QUERY=true` is set.  The
    flag causes drizzle-orm to emit every SQL query together with its
    bound parameter values, which include OAuth access tokens (stored
    plain in the database), authorization codes, and other secrets;
    leaving it enabled in production exposes those secrets to anyone
    with read access to the application logs (or to a downstream
    collector such as Sentry or a file sink).

 -  The OAuth PKCE code-challenge check and the OAuth multi-credential
    client-secret consistency check are now compared in constant time
    using `crypto.timingSafeEqual`.  (The primary client-secret
    authentication path runs as a Postgres equality predicate and is
    unchanged.)  The PKCE comparison is between two SHA-256 hashes
    (low practical timing-attack risk) and the multi-credential
    consistency check only fires when a client presents the same
    credentials via more than one mechanism, so neither was a
    confirmed exploitation primitive, but constant-time comparison is
    the correct defence-in-depth posture for any user-space operation
    on a secret.


Version 0.8.4
-------------

Released on May 14, 2026.

 -  Fixed a bug where boosting a quote post would incorrectly copy the
    `quote_id` to the outer boost wrapper status, causing clients like
    SubwayTooter to fail to display the quoted post correctly.  The
    `quote_id` and `quote` fields now only appear inside the inner `reblog`
    object.  [[#480]]

 -  Fixed a bug where no logs were output when running as a worker node
    (`NODE_TYPE=worker`).  The logging system was only initialized when the
    web server started, so worker-only processes ran silently regardless of
    the `LOG_LEVEL` setting.  [[#478]]

[#478]: https://github.com/fedify-dev/hollo/issues/478
[#480]: https://github.com/fedify-dev/hollo/issues/480


Version 0.8.3
-------------

Released on May 10, 2026.

 -  Upgraded Fedify to 2.1.12 to fix a critical SSRF (Server-Side Request
    Forgery) vulnerability where private IPv4 addresses encoded as IPv6 literals
    could bypass security checks during remote ActivityPub object fetching.


Version 0.8.2
-------------

Released on May 5, 2026.

 -  Fixed a security vulnerability where the hashtag follow/unfollow API
    endpoints were missing an ownership filter, allowing a single authenticated
    request to modify followed tags for all account owners in the database.
    [[#429] by tomaioo]

[#429]: https://github.com/fedify-dev/hollo/pull/429


Version 0.8.1
-------------

Released on April 27, 2026.

 -  Fixed thumbnail cleanup preview counts over 999 being truncated after the
    localized count was passed through the redirect URL.  The preview now keeps
    the raw count in the URL and formats it only when rendering.  [[#451]]

[#451]: https://github.com/fedify-dev/hollo/issues/451


Version 0.8.0
-------------

Released on April 27, 2026.

 -  Added support for separating worker nodes from the web server for better
    scalability in high-traffic scenarios.  This allows running web server and
    background workers (Fedify message queue and import worker) in separate
    processes, preventing heavy federation workloads from slowing down web
    server responsiveness.  This is particularly beneficial for instances with
    thousands of followers where a single post can generate thousands of
    outbox messages.  [[#350]]

     -  Added `NODE_TYPE` environment variable to control which components run
        in each process: `all` (default, current behavior), `web` (web server
        only), or `worker` (workers only).
     -  All nodes share the same PostgreSQL database, which acts as the message
        queue backend using `LISTEN`/`NOTIFY` for real-time message delivery.
     -  Added comprehensive documentation for Docker Compose, systemd, and
        manual deployment setups with worker separation.
     -  Added `pnpm worker` script for running worker-only nodes.

 -  Reduced idle memory usage by lazy-loading several heavy dependencies and
    startup-only code paths based on actual memory measurements.  This lowers
    the baseline footprint of `NODE_TYPE=all`, `web`, and `worker`
    deployments, especially on single-user instances with filesystem storage.
    [[#435]]

     -  Markdown formatting now loads Shiki only when rich text formatting is
        actually needed, instead of at server startup.
     -  Filesystem deployments no longer pull S3-specific storage code into the
        initial web server startup path.
     -  The web server and worker process now import each other's code paths
        only when the selected `NODE_TYPE` needs them.
     -  Preview card scraping, media processing, and authentication helpers now
        load on demand instead of eagerly during route registration.

 -  Added a production build step powered by `tsdown`, and changed
    `pnpm prod` and `pnpm worker` to run the compiled JavaScript output with
    Node.js instead of running TypeScript through `tsx`.  Docker images now
    build these JavaScript files in a builder stage and include them in the
    runtime image.  [[#357]]

 -  Moved remote replies scraping from synchronous post ingestion to a
    rate-limited background worker.  Remote posts now enqueue reply collection
    scraping jobs instead of fetching nested replies inline, which prevents
    slow or very large remote reply collections from delaying federation
    processing.  [[#445], [#447]]

     -  Added per-origin throttling and `429 Too Many Requests` backoff for
        remote replies scraping.
     -  Added bounded scraping controls:
        `REMOTE_REPLIES_SCRAPE_DEPTH`, `REMOTE_REPLIES_SCRAPE_MAX_ITEMS`,
        `REMOTE_REPLIES_SCRAPE_INTERVAL_SECONDS`,
        `REMOTE_REPLIES_SCRAPE_BACKOFF_SECONDS`, and
        `REMOTE_REPLIES_SCRAPE_COOLDOWN_SECONDS`.

 -  Added automatic refresh of stale remote actor profiles.  When receiving
    activities like `Announce` or `Create(Note)`, Hollo now checks if the
    actor's cached data is stale and asynchronously refreshes their profile
    in the background.  This helps keep remote actor information (avatars,
    display names, etc.) up to date without relying solely on `Update`
    activities from remote servers.  [[#348]]

     -  Added `REMOTE_ACTOR_STALENESS_DAYS` environment variable to configure
        how many days before a remote actor's data is considered stale.
        Defaults to `7` days.
     -  Added `REFRESH_ACTORS_ON_INTERACTION` environment variable.  When set
        to `true`, checks for stale actors on all activity types (likes, emoji
        reactions, follows, etc.).  When `false` (default), only checks on
        activities that appear in timelines (`Announce`, `Create`).

 -  Added Mastodon 4.5-compatible quote post APIs.  The `quote` field on
    Status entities now uses the Mastodon `Quote` entity format
    (`{ state, quoted_status }`) instead of the previous Fedibird-style flat
    status format.  The `quote_id` field is kept for backward compatibility.

     -  Added `quoted_status_id` parameter to `POST /api/v1/statuses` as the
        Mastodon 4.5 way to create quote posts (alongside existing `quote_id`).
     -  Added `quotes_count` field to Status entities.
     -  Added `quote_approval` field to Status entities indicating whether
        a post can be quoted.
     -  Added `GET /api/v1/statuses/:id/quotes` endpoint to list quotes
        of a post with cursor-based pagination.
     -  Added `POST /api/v1/statuses/:id/quotes/:quoting_status_id/revoke`
        endpoint to let users revoke quotes of their posts.
     -  The `quote_approval_policy` parameter is accepted but ignored
        (all public/unlisted posts are freely quotable).

 -  Added automatic cleanup of unreachable remote actors on permanent
    delivery failures.  When sending activities to followers' inboxes fails
    permanently, Hollo now cleans up the associated records to avoid
    retrying delivery to dead servers.

     -  On `404 Not Found`: removes follower relationships for the failed
        actor so that future activities are no longer delivered to them.
        The account record itself is preserved.
     -  On `410 Gone`: deletes the remote account entirely (along with
        associated follows, mentions, likes, etc. via cascade) since the
        actor is explicitly marked as permanently gone.

 -  Improved inbox handling for deleted remote actors using Fedify 2.1.0's
    unverified activity hooks.  Hollo now acknowledges unverifiable `Delete`
    activities with `202 Accepted` when the signing key fetch fails with
    `410 Gone`, preventing repeated delivery retries for actors that have
    already been permanently deleted.

 -  Optimized follower-only status visibility checks by preloading approved
    follow relationships and reusing simple `WHERE IN` conditions for status,
    conversation context, quote, and timeline queries.  [[#173], [#448]]

 -  Added `FEDIFY_DEBUG` environment variable to enable the [Fedify debugger],
    an embedded real-time dashboard for inspecting ActivityPub traces and
    activities.  When enabled, the debug dashboard is accessible at
    `/__debug__/`.  Intended for development use only.

 -  Added outbound activity ordering keys for stateful federation actions,
    using Fedify 2.0's ordered message delivery support.  This ensures
    remote servers process related actions in order, including post
    create/update/delete, reblog/unreblog, like/unlike,
    emoji reaction/unreaction, follow request lifecycle messages,
    block/unblock, and post updates triggered by replies and poll votes.

 -  Fixed remote account force refresh and actor refresh getting stuck when a
    canonical fediverse handle had moved to a new actor IRI while a stale
    remote account row still claimed the old handle.  Hollo now verifies the
    canonical handle owner via WebFinger, deletes the stale remote account and
    its dependent data, and then updates or inserts the current actor.  When
    the conflict cannot be verified safely, force refresh now shows an explicit
    canonical handle conflict error instead of failing with a raw database
    unique-constraint error.  [[#424]]

 -  Added profile-specific tagged post pages at `/:handle/tagged/:tag`, so
    users can browse only posts from a given profile that use a particular
    hashtag.  The Mastodon-compatible `GET /api/v1/accounts/:id/statuses`
    endpoint now also applies its existing `tagged` query parameter to filter
    account timelines by hashtag.  [[#420]]

 -  Added an account-level preference for whether content warnings should be
    expanded by default.  The setting is available in the dashboard account
    editor and is now returned from `GET /api/v1/preferences`, which helps
    clients like Phanpy honor each account's preferred CW behavior.  [[#425]]

 -  Fixed Mastodon API compatibility for clients such as the official Mastodon
    iOS app by returning empty arrays for unimplemented trends and suggestions
    endpoints instead of `404 Not Found` responses.  The suggestions endpoints
    still require an authenticated user token.  [[#421], [#427] by Vignesh]

 -  Added a new dashboard page for thumbnail cleanup at `/thumbnail_cleanup`.
    Thumbnails from remote posts that have not been bookmarked, liked, reacted
    to, shared nor quoted by a local account before a given cut-off data can
    be mass-deleted in order to lower storage demand. The original posts are
    not deleted, neither is the relationship to the original media nor the `alt`
    text.  [[#409], [#436] by aliceif]

 -  Upgraded Fedify to 2.1.10.

[Fedify debugger]: https://fedify.dev/manual/debug
[#173]: https://github.com/fedify-dev/hollo/issues/173
[#348]: https://github.com/fedify-dev/hollo/issues/348
[#350]: https://github.com/fedify-dev/hollo/issues/350
[#357]: https://github.com/fedify-dev/hollo/issues/357
[#409]: https://github.com/fedify-dev/hollo/issues/409
[#420]: https://github.com/fedify-dev/hollo/issues/420
[#421]: https://github.com/fedify-dev/hollo/issues/421
[#424]: https://github.com/fedify-dev/hollo/issues/424
[#425]: https://github.com/fedify-dev/hollo/issues/425
[#427]: https://github.com/fedify-dev/hollo/pull/427
[#435]: https://github.com/fedify-dev/hollo/issues/435
[#436]: https://github.com/fedify-dev/hollo/pull/436
[#445]: https://github.com/fedify-dev/hollo/issues/445
[#447]: https://github.com/fedify-dev/hollo/pull/447
[#448]: https://github.com/fedify-dev/hollo/pull/448


Version 0.7.18
--------------

Released on June 4, 2026.

 -  Upgraded Fedify to 1.10.11 to address a security vulnerability in SSRF
    mitigation.  [[CVE-2026-50131]]


Version 0.7.17
--------------

Released on May 21, 2026.

 -  Upgraded Fedify to 1.10.10 to fix a security vulnerability in Linked Data
    Signature verification that could allow certain signed activities to be
    interpreted differently than intended.  [[CVE-2026-42462]]


Version 0.7.16
--------------

Released on May 19, 2026.

 -  Fixed a security vulnerability where any federated actor could send a
    `Delete` activity to remove cached remote posts authored by any other
    actor, because the inbox handler matched only on the post IRI without
    verifying the deleter's identity.  `Delete` activities are now ignored
    unless the actor's origin matches the post author's origin.

 -  Fixed a security vulnerability where an `Update` activity could overwrite
    or first-materialize a remote post under another instance's authority.
    The inbox handler now refuses an `Update` whose actor origin does not
    match the embedded object's `id` origin.

 -  Fixed a security vulnerability where an `Announce` activity from a
    different origin than the announced object could first-materialize a
    cached post from attacker-controlled embedded content, masquerading
    as another actor's post.  Cross-origin announces of previously unknown
    objects are now re-fetched from the canonical URL before being
    persisted, and the embedded body is no longer trusted to overwrite a
    post that is already known locally.

    As a deliberate trade-off, a cross-origin `Announce` of a previously
    unknown post is dropped when the canonical origin is unreachable
    (down, rate-limiting, or rejecting Hollo's signed fetch).  Honoring
    the embedded body in that case would re-introduce the masquerade
    vector that this change closes—an attacker can always craft an
    embedded object whose `id` and `attributedTo` agree on a victim
    origin, so the only safe source for the canonical content is the
    canonical origin itself.  In practice this affects relay-mediated
    boosts and cross-instance reposts when the source instance is
    temporarily offline; locally cached posts and same-origin announces
    are unaffected.

 -  The login and OTP session cookies are now set with `HttpOnly`,
    `SameSite=Lax`, and (over HTTPS) `Secure`.  Previously these cookies
    were set without explicit attributes, so a single reflected XSS could
    exfiltrate the session and cross-site POSTs could forge admin
    actions.

 -  Hono's CSRF middleware is now applied to every cookie-authenticated
    web route (`/login`, `/login/otp`, `/logout`, `/setup`, `/auth`,
    `/accounts`, `/emojis`, `/federation`) and to `POST /oauth/authorize`.
    Without this, a malicious page could submit a hidden cross-site form
    to trigger state-changing actions (disable 2FA, delete an account,
    silently authorize an OAuth app, etc.) on behalf of a logged-in
    admin.  `/oauth/token`, `/oauth/revoke`, `/oauth/userinfo`, and the
    `/api/*` namespace continue to authenticate with client credentials
    or bearer tokens and are intentionally not affected.

 -  The application error handler now returns the response carried by
    `HTTPException` instead of rethrowing it as a generic 500.  Without
    this, middleware that signals refusal by throwing
    `HTTPException(403, …)` (the new CSRF middleware, among others)
    would have surfaced as opaque 500 responses to clients.

 -  Incoming `Follow`, `Like`, `EmojiReact`, and `Announce` activities
    from a blocked actor are now silently dropped.  Previously a block
    only flipped auto-approval on incoming follow requests and did
    nothing for protected accounts, likes, reactions, or
    announcements—a blocker still saw notifications and timeline
    entries from the actor they had blocked.

 -  Pinned the transitive `fast-xml-parser` dependency (carried in via
    the AWS SDK that backs S3 storage) using `pnpm.overrides`.  v4
    consumers now resolve to `^4.5.5` (fixing the critical entity-
    encoding bypass and several high-severity parser issues) and v5
    consumers resolve to `^5.7.0`.  Each AWS SDK is kept on its
    expected major version to preserve API compatibility; the single
    remaining “XMLBuilder unescaped delimiter” moderate advisory is
    only patched on v5.7.0+ and is not addressed here because forcing
    AWS SDK v4 consumers onto fast-xml-parser v5 would risk runtime
    regressions on S3 deployments.

 -  Hollo now warns at startup whenever `LOG_QUERY=true` is set.  The
    flag causes drizzle-orm to emit every SQL query together with its
    bound parameter values, which include OAuth access tokens (stored
    plain in the database), authorization codes, and other secrets;
    leaving it enabled in production exposes those secrets to anyone
    with read access to the application logs (or to a downstream
    collector such as Sentry or a file sink).

 -  The OAuth PKCE code-challenge check and the OAuth multi-credential
    client-secret consistency check are now compared in constant time
    using `crypto.timingSafeEqual`.  (The primary client-secret
    authentication path runs as a Postgres equality predicate and is
    unchanged.)  The PKCE comparison is between two SHA-256 hashes
    (low practical timing-attack risk) and the multi-credential
    consistency check only fires when a client presents the same
    credentials via more than one mechanism, so neither was a
    confirmed exploitation primitive, but constant-time comparison is
    the correct defence-in-depth posture for any user-space operation
    on a secret.


Version 0.7.15
--------------

Released on May 10, 2026.

 -  Upgraded Fedify to 1.10.9 to fix a critical SSRF (Server-Side Request
    Forgery) vulnerability where private IPv4 addresses encoded as IPv6 literals
    could bypass security checks during remote ActivityPub object fetching.


Version 0.7.14
--------------

Released on May 5, 2026.

 -  Fixed a security vulnerability where the hashtag follow/unfollow API
    endpoints were missing an ownership filter, allowing a single authenticated
    request to modify followed tags for all account owners in the database.
    [[#429] by tomaioo]


Version 0.7.13
--------------

Released on April 26, 2026.

 -  Fixed a Mastodon API compatibility regression where replies to local posts
    were stored as `status` notifications, causing clients to show generic
    “posted” titles instead of reply notifications.  Replies are now stored as
    `mention` notifications.  [[#380]]

[#380]: https://github.com/fedify-dev/hollo/issues/380


Version 0.7.12
--------------

Released on April 25, 2026.

 -  Fixed a federation bug where duplicate Announce activities from the same
    actor for the same post could fail with a database uniqueness error instead
    of being treated idempotently.  [[#443], [#444]]

[#443]: https://github.com/fedify-dev/hollo/issues/443
[#444]: https://github.com/fedify-dev/hollo/issues/444


Version 0.7.11
--------------

Released on April 21, 2026.

 -  Fixed a security vulnerability where a public profile's Atom feed could
    expose followers-only posts and direct messages.  The Atom feed now only
    serves public and unlisted posts.  [[#440]]

[#440]: https://github.com/fedify-dev/hollo/issues/440


Version 0.7.10
--------------

Released on April 8, 2026.

 -  Upgraded Fedify to 1.10.8 for performance improvements and interoperability
    fixes.


Version 0.7.9
-------------

Released on March 29, 2026.

 -  Reduced the risk of long-running PostgreSQL transactions during federation
    processing.  Federation inbox handlers and remote actor post imports no
    longer wrap remote post/account persistence in explicit transactions, which
    could otherwise stay open while fetching remote ActivityPub objects,
    preview cards, and media attachments.  This should reduce `INSERT waiting`
    pile-ups and improve resilience when remote servers are slow or
    unresponsive.  [[#411]]

 -  Fixed a bug where timeline markers hadn't allowed partial updates.
    [[#412] by Nicole Mikołajczyk]

 -  Fixed a Mastodon API compatibility bug where some serialized statuses had
    emitted `null` mention URLs or unsupported attachment types, which could
    break rendering in Moshidon custom lists.  Mention URLs now fall back to
    the account IRI, and unsupported media types are normalized to
    `unknown`.  [[#414]]

[#411]: https://github.com/fedify-dev/hollo/issues/411
[#412]: https://github.com/fedify-dev/hollo/pull/412
[#414]: https://github.com/fedify-dev/hollo/issues/414


Version 0.7.8
-------------

Released on March 27, 2026.

 -  Upgraded Fedify to 1.10.5 for security reasons.  [[CVE-2026-34148]]

[CVE-2026-34148]: https://github.com/fedify-dev/fedify/security/advisories/GHSA-gm9m-gwc4-hwgp


Version 0.7.7
-------------

Released on March 13, 2026.

 -  Fixed video thumbnail generation failing for some MP4/MOV files by writing
    the video data to a temporary file instead of piping it via stdin
    (`pipe:0`), which does not support seeking.  [[#397], [#398] by NTSK]

[#397]: https://github.com/fedify-dev/hollo/issues/397
[#398]: https://github.com/fedify-dev/hollo/pull/398


Version 0.7.6
-------------

Released on March 11, 2026.

 -  Fixed a federation interoperability bug where reactions (`Like` and
    `EmojiReact`) to remote posts could be ignored when the activity `object`
    used a remote IRI that did not match Hollo's local URI pattern.
    Inbox handlers now fall back to resolving posts by `posts.iri`, so remote
    self-reactions (e.g., Misskey users reacting to their own remote notes)
    are persisted and shown correctly in Mastodon-compatible clients.  [[#394]]

 -  Hardened inbox reaction processing to tolerate duplicate deliveries by
    making `Like`/`EmojiReact` inserts idempotent, preventing duplicate-key
    failures during federation retries.

 -  Upgraded Fedify to 1.10.4.

[#394]: https://github.com/fedify-dev/hollo/issues/394


Version 0.7.5
-------------

Released on March 3, 2026.

 -  Fixed a bug where posts from blocked accounts could still appear in
    timeline inboxes (`/api/v1/timelines/home` and list timelines) when
    `TIMELINE_INBOXES` was enabled.  Timeline filtering now consistently
    excludes blocked accounts, including shared posts and replies related
    to blocked accounts.


Version 0.7.4
-------------

Released on February 24, 2026.

 -  Fixed a federation interoperability bug where follow requests to some
    Bonfire instances could remain pending even after receiving `Accept` or
    `Reject` activities.  Inbox follow handlers now fall back to resolving the
    embedded `Follow` object (with `crossOrigin: "trust"`) and match by actor
    when the `object` ID does not match Hollo's stored follow IRI.  [[#373]]

 -  Fixed a bug where the local account's `followingCount` was not updated
    when an `Accept` activity was processed via the fallback path that resolves
    the embedded `Follow` object (Path B).  The handler was incorrectly passing
    the accepting actor's account ID to `updateAccountStats` instead of the
    local follower's account ID.  [[#374]]

[#373]: https://github.com/fedify-dev/hollo/issues/373
[#374]: https://github.com/fedify-dev/hollo/issues/374


Version 0.7.3
-------------

Released on February 23, 2026.

 -  Temporarily changed Fedify's `firstKnock` setting to
    `draft-cavage-http-signatures-12` for outbound inbox deliveries as a
    compatibility workaround for Bonfire's current signature handling.
    This is intended to be reverted to Fedify's default RFC 9421-first
    behavior after the Bonfire fix is released.
    [[bonfire-networks/activity\_pub#8][bonfire-networks/activity_pub#8]]

[bonfire-networks/activity_pub#8]: https://github.com/bonfire-networks/activity_pub/issues/8


Version 0.7.2
-------------

Released on February 10, 2026.

 -  Fixed a security vulnerability where DMs and followers-only posts were
    exposed through the ActivityPub outbox endpoint without authorization.
    The outbox now only serves public and unlisted posts.  Any unauthenticated
    request to the outbox could previously retrieve all posts regardless of
    their visibility setting.  [[CVE-2026-25808]]

[CVE-2026-25808]: https://github.com/fedify-dev/hollo/security/advisories/GHSA-6r2w-3pcj-v4v5


Version 0.7.1
-------------

Released on February 4, 2026.

 -  Fixed emoji reaction notifications not displaying emoji information in
    Mastodon-compatible clients. The `/api/v1/notifications` endpoint now
    includes top-level `emoji` and `emoji_url` fields for `emoji_reaction`
    notifications, compatible with Pleroma/Akkoma clients like Phanpy.
    [[#358]]

[#358]: https://github.com/fedify-dev/hollo/issues/358


Version 0.7.0
-------------

Released on January 24, 2026.

 -  Implemented advanced search query operators for the `/api/v2/search`
    endpoint, enabling Mastodon-compatible search filtering.  Supported
    operators include:

     -  `has:media` / `has:poll` — Filter by attachments
     -  `is:reply` / `is:sensitive` — Filter by post characteristics
     -  `language:xx` — Filter by ISO 639-1 language code
     -  `from:username` — Filter by author (supports `@user`, `user@domain`)
     -  `mentions:username` — Filter by mentioned user
     -  `before:YYYY-MM-DD` / `after:YYYY-MM-DD` — Filter by date range
     -  Negation with `-` prefix (e.g., `-has:media`)
     -  `OR` operator for alternative matches
     -  Parentheses for grouping (e.g., `(from:alice OR from:bob) has:poll`)

 -  Significantly improved `/api/v1/notifications` endpoint performance by
    implementing a materialized notifications system. The endpoint now uses
    dedicated `notifications` and `notification_groups` tables instead of
    generating notifications on-demand via complex SQL queries, resulting in
    approximately 24% improvement (2.5s → 1.9s). Key changes include:

     -  Added `notifications` table to store notification events as they occur
        during federation activities (follows, likes, mentions, shares, etc).
     -  Added `notification_groups` table for Mastodon-compatible notification
        grouping and aggregation metadata.
     -  Implemented automatic notification creation in federation inbox handlers
        for all notification types.
     -  Backfilled recent notifications (100 per type) during migration to
        prevent empty notification lists after upgrade.
     -  Poll expiry notifications are queried dynamically on-demand since they
        cannot be pre-generated without background job scheduling.

 -  Enabled gzip/deflate compression for all API responses, reducing response
    sizes by 70–92% and improving overall API performance. For example,
    `/api/v1/notifications` responses are now compressed from 767KB to 58KB,
    `/api/v1/timelines/home` from 91KB to 14KB, resulting in faster load times
    and reduced bandwidth usage.

 -  Implemented Mastodon v2 grouped notifications API (`/api/v2/notifications`),
    which provides server-side notification grouping to reduce client complexity
    and improve performance. The API groups notifications of types `favourite`,
    `follow`, `reblog`, `admin.sign_up`, and `emoji_reaction` together when they
    target the same post or account. New endpoints include:

     -  `GET /api/v2/notifications`: Get paginated grouped notifications with
        deduplicated accounts and statuses
     -  `GET /api/v2/notifications/:group_key`: Get a specific notification
        group
     -  `GET /api/v2/notifications/:group_key/accounts`: Get all accounts in a
        notification group
     -  `POST /api/v2/notifications/:group_key/dismiss`: Dismiss a notification
        group
     -  `GET /api/v2/notifications/unread_count`: Get unread notification count

 -  Fixed `POST /api/v1/statuses` and `PUT /api/v1/statuses/:id` endpoints
    rejecting FormData requests.  These endpoints now properly accept both
    JSON and FormData content types, improving compatibility with Mastodon
    clients that send `multipart/form-data` requests.
    [[#170], [#171] by Emelia Smith]

 -  Fixed a bug where multiple JSON objects were written on a single line
    in log files when `LOG_FILE` environment variable was set.  Upgraded
    LogTape to 2.0.0 and now uses `jsonLinesFormatter` to ensure proper
    JSON Lines format with one JSON object per line.  [[#174]]

 -  Fixed `POST /api/v1/statuses` endpoint rejecting requests with `null`
    values in optional fields. The endpoint now properly accepts `null`
    values for fields like `media_ids`, `poll`, `spoiler_text`,
    `in_reply_to_id`, and other optional parameters, improving
    compatibility with Mastodon clients.  [[#177], [#179] by Lee ByeongJun]

 -  Implemented asynchronous import job processing with a background worker
    to improve the reliability and performance of account data imports
    (following accounts, lists, muted/blocked accounts, bookmarks).
    Large imports no longer block the HTTP request, and users can see
    real-time progress of their imports.  [[#94], [#295] by Juyoung Jung]

 -  Improved instance API responses for better third-party client compatibility.
    [[#296] by Juyoung Jung]

     -  `GET /api/v1/instance`: Added `configuration.accounts.max_featured_tags`
        field, `thumbnail` field with Hollo logo, and implemented actual `stats`
        values (`user_count`, `status_count`, `domain_count`) from the database.
     -  `GET /api/v2/instance`: Added `thumbnail` object with `url`, `blurhash`,
        and `versions` fields, `icon` array, and updated `max_featured_tags` and
        `max_pinned_statuses` values from 0 to 10.

 -  Fixed OAuth token endpoint rejecting requests from clients that send
    credentials via both HTTP Basic authentication and request body
    simultaneously.  The endpoint now accepts such requests if the credentials
    are identical, improving compatibility with clients like tooot.
    [[#296] by Juyoung Jung]

 -  Upgraded Fedify to 1.10.0.

 -  Added `prev` link to the `Link` header in `/api/v1/notifications` API
    responses for Mastodon-compatible pagination.  This allows clients to
    efficiently fetch new notifications since the last received notification,
    improving caching capabilities and reducing server load.  [[#312]]

 -  Fixed OAuth token endpoint failing to parse request body when HTTP clients
    don't send `Content-Type` header.  Some clients like Lobsters' Sponge
    HTTP client don't set `Content-Type` for POST requests with form data,
    causing authentication failures.  The endpoint now correctly parses
    URL-encoded form data even when `Content-Type` is missing or set to
    `text/plain`.

 -  Implemented Mastodon 4.5.0 quote notification types (`quote` and
    `quoted_update`) for improved quote post interaction tracking.
    Users now receive notifications when their posts are quoted by others
    and when posts they've quoted are edited by the original authors.
    Key features include:

     -  Added `quote` notification type that triggers when someone quotes
        your post, with the notification showing the quote post itself.
     -  Added `quoted_update` notification type that triggers when a post
        you quoted is edited, with the notification showing your quote post
        to provide context.
     -  Both notification types are non-groupable, meaning each quote or edit
        generates an individual notification for better visibility.
     -  Self-quotes (quoting your own posts) do not generate notifications
        to avoid unnecessary noise.
     -  Existing quote posts are automatically backfilled with notifications
        during migration to ensure consistent notification history.
     -  Added database index on `posts.quote_target_id` for improved query
        performance when looking up quote relationships.

 -  Removed dependency on deprecated *fluent-ffmpeg* package and now invoke
    ffmpeg binary directly for video screenshot generation.  This change
    improves reliability by preventing request failures when video screenshot
    generation encounters errors.  On failure, a default screenshot (Hollo
    logo) is now returned instead of aborting the entire upload request, and
    ffmpeg error output is logged for debugging.  [[#333] by Peter Jeschke]

 -  Fixed a bug where querying the `/api/v1/notifications` and
    `/api/v2/notifications` endpoints with unknown notification types
    (e.g., `types[]=reaction` from clients like Moshidon) resulted in
    `500 Internal Server Error` responses due to database enum validation
    failures.  The endpoints now filter out unknown notification types before
    passing them to the database layer, returning an empty result instead of
    an error.  [[#334] by Peter Jeschke]

 -  Fixed a bug where the `/api/v2/search` endpoint did not properly enforce
    the `limit` parameter on search results.  The endpoint now correctly
    limits the number of returned accounts and statuses to the requested
    limit (default 20, maximum 40), improving Mastodon API compatibility
    and preventing potential performance issues with large result sets.
    [[#210]]

 -  Significantly improved `/api/v2/search` endpoint performance when searching
    by URL or handle.  The endpoint now responds in approximately 1.4 seconds
    for URL searches, down from 8–10 seconds previously (approximately 85%
    improvement).  Key optimizations include:

     -  Skip unnecessary `lookupObject` calls for non-URL/non-handle queries,
        reducing remote federation lookups by 2–3 seconds.
     -  Skip full-text search on `posts.content_html` column when the query
        is a URL and the post is found in cache lookup (by IRI or URL),
        eliminating expensive table scans that took ~8 seconds.
     -  Added shared `HANDLE_PATTERN` regex in *src/patterns.ts* for
        consistent WebFinger handle validation across v1 and v2 APIs.

[#94]: https://github.com/fedify-dev/hollo/issues/94
[#170]: https://github.com/fedify-dev/hollo/issues/170
[#171]: https://github.com/fedify-dev/hollo/pull/171
[#174]: https://github.com/fedify-dev/hollo/pull/174
[#177]: https://github.com/fedify-dev/hollo/issues/177
[#179]: https://github.com/fedify-dev/hollo/pull/179
[#210]: https://github.com/fedify-dev/hollo/issues/210
[#295]: https://github.com/fedify-dev/hollo/pull/295
[#296]: https://github.com/fedify-dev/hollo/pull/296
[#312]: https://github.com/fedify-dev/hollo/issues/312
[#333]: https://github.com/fedify-dev/hollo/pull/333
[#334]: https://github.com/fedify-dev/hollo/pull/334


Version 0.6.20
--------------

Released on February 10, 2026.

 -  Fixed a security vulnerability where DMs and followers-only posts were
    exposed through the ActivityPub outbox endpoint without authorization.
    The outbox now only serves public and unlisted posts.  Any unauthenticated
    request to the outbox could previously retrieve all posts regardless of
    their visibility setting.  [[CVE-2026-25808]]


Version 0.6.19
--------------

Released on December 20, 2025.

 -  Upgraded Fedify to 1.6.15 to fix a ReDoS (Regular Expression Denial of
    Service) vulnerability in Fedify's HTML parsing code.  An attacker could
    exploit this vulnerability to cause denial of service by sending malicious
    HTML responses during federation operations.  [[CVE-2025-68475]]

[CVE-2025-68475]: https://github.com/fedify-dev/fedify/security/advisories/GHSA-rchf-xwx2-hm93


Version 0.6.18
--------------

Released on November 15, 2025.

 -  Reverted the `/api/v1/notifications` endpoint query optimization from 0.6.17
    due to a regression that caused server errors when serializing reactions
    without account information. The optimization attempted to reduce query
    complexity by separating post data loading, but inadvertently broke reaction
    serialization for nested posts (shares and quotes). Database indexes added
    in 0.6.17 are retained.


Version 0.6.17
--------------

Released on November 15, 2025.

 -  Significantly improved `/api/v1/notifications` endpoint performance by
    optimizing database queries and restructuring data loading strategy.
    The endpoint now responds in under 1.6 seconds, down from over 2.5 seconds
    previously (approximately 40% improvement). Key optimizations include:

     -  Pre-fetching muted and blocked account IDs to eliminate correlated
        subqueries in notification type queries.
     -  Separating post data loading into multiple targeted queries instead of
        using deeply nested lateral joins, reducing query complexity and
        execution time.
     -  Adding strategic database indexes on `follows`, `mutes`, `likes`, and
        `reactions` tables to improve query performance.


Version 0.6.16
--------------

Released on November 12, 2025.

 -  Fixed search functionality not returning any results when searching for
    post content.

 -  Fixed search results including shared posts (reposts/reblogs). Search now
    shows only original posts and replies, excluding shares.


Version 0.6.15
--------------

Released on November 7, 2025.

 -  Significantly improved `/nodeinfo/2.1` endpoint performance by optimizing
    database queries and adding appropriate indexes. The endpoint now responds
    in under 1 second even with millions of federated posts, down from 5–15
    seconds previously. This prevents load balancer health check failures and
    external service timeouts.  [[#282]]

[#282]: https://github.com/fedify-dev/hollo/issues/282


Version 0.6.14
--------------

Released on October 7, 2025.

 -  Fixed a critical security vulnerability where direct messages (DMs) were
    visible to all authenticated users regardless of whether they were
    participants in the conversation. The visibility filter now correctly
    restricts direct messages to only the sender and mentioned recipients,
    preventing unauthorized access to private conversations.
    [[#247], [#255] by Hyeonseo Kim]

[#247]: https://github.com/fedify-dev/hollo/issues/247
[#255]: https://github.com/fedify-dev/hollo/pull/255


Version 0.6.13
--------------

Released on October 7, 2025.

 -  Fixed a bug where replies from followers who are not followed back were not
    visible in conversation threads. The visibility filter now correctly
    includes posts that mention the authenticated user, ensuring that all
    replies directed to the user are displayed regardless of follow-back status.


Version 0.6.12
--------------

Released on October 4, 2025.

 -  Fixed a critical security vulnerability where direct messages were leaked
    on public post pages. The replies list below posts now correctly filters
    to show only public or unlisted replies, preventing private conversations
    from being exposed.  [[#246], [#248] by Hyeonseo Kim]

[#246]: https://github.com/fedify-dev/hollo/issues/246
[#248]: https://github.com/fedify-dev/hollo/pull/248


Version 0.6.11
--------------

Released on September 17, 2025.

 -  Fixed a bug where `Like` activities from Bluesky via BridgyFed were not
    being received due to invalid AT Protocol URIs.  This was resolved by
    upgrading Fedify to 1.5.9, which includes improved AT Protocol URI
    handling to properly parse URIs with DID authorities.  [[#217]]

[#217]: https://github.com/fedify-dev/hollo/issues/217


Version 0.6.10
--------------

Released on August 26, 2025.

 -  Upgraded Fedifyh to 1.5.7 which fixes a bug where HTTP Signature
    verification failed for requests having `created` or `expires` fields
    in their `Signature` header, causing `500 Internal Server Error` responses
    in inbox handlers.


Version 0.6.9
-------------

Released on August 25, 2025.

 -  Fixed a bug where ActivityPub Discovery failed to recognize XHTML
    self-closing `<link>` tags. The HTML/XHTML parser now correctly handles
    whitespace before the self-closing slash (`/>`), improving compatibility
    with XHTML documents that follow the self-closing tag format.

 -  Upgraded Fedify to 1.5.6.


Version 0.6.8
-------------

Released on August 21, 2025.

 -  Fixed a critical bug introduced in 0.6.7 where the search query would return
    too many results, causing out-of-memory errors and query timeouts.  The
    issue was caused by incorrect logical operator precedence when filtering
    future-dated posts.  [[#207], [#208] by aliceif]

[#207]: https://github.com/fedify-dev/hollo/issues/207
[#208]: https://github.com/fedify-dev/hollo/pull/208


Version 0.6.7
-------------

Released on August 19, 2025.

 -  Fixed timeline pollution caused by future-dated posts from malicious or
    misconfigured remote instances.  Posts with timestamps more than 5 minutes
    in the future are now filtered from all timeline endpoints while preserving
    them in the database for future display.  [[#199], [#201] by Hyeonseo Kim]

[#199]: https://github.com/fedify-dev/hollo/issues/199
[#201]: https://github.com/fedify-dev/hollo/pull/201


Version 0.6.6
-------------

Released on August 8, 2025.

 -  Upgrade Fedify to 1.5.5, which includes a critical security
    fix [CVE-2025-54888] that addresses an authentication bypass
    vulnerability allowing actor impersonation.  [[CVE-2025-54888]]

[CVE-2025-54888]: https://github.com/fedify-dev/fedify/security/advisories/GHSA-6jcc-xgcr-q3h4


Version 0.6.5
-------------

Released on July 17, 2025.

 -  Fixed an HTML injection vulnerability where form elements, scripts, and
    other potentially dangerous HTML tags in federated posts were not properly
    sanitized before rendering.  This could allow malicious actors to inject
    forms for phishing, execute JavaScript, or perform CSRF attacks.
    The fix implements strict HTML sanitization using an allowlist approach
    to ensure only safe HTML elements and attributes are rendered.
    [[CVE-2025-53941]]

[CVE-2025-53941]: https://github.com/fedify-dev/hollo/security/advisories/GHSA-w7gc-g3x7-hq8h


Version 0.6.4
-------------

Released on July 7, 2025.

 -  Fixed a regression bug where follower-only posts were returning
    `404 Not Found` errors when accessed through conversation threads. This was
    caused by improper OAuth scope checking that only accepted `read:statuses`
    scope but tokens contain `read` scope:  [[#169], [#172]]

     -  `GET /api/v1/statuses/:id`
     -  `GET /api/v1/statuses/:id/context`

[#169]: https://github.com/fedify-dev/hollo/issues/169
[#172]: https://github.com/fedify-dev/hollo/pull/172


Version 0.6.3
-------------

Released on June 23, 2025.

 -  Fixed a bug where remote posts mentioning the same user multiple times
    could not be retrieved due to database constraint violations.


Version 0.6.2
-------------

Released on June 8, 2025.

 -  Fixed an issue where Hollo 0.6.x installations upgraded from Hollo 0.5.x
    or earlier failed to sign in with Elk, a popular Mastodon client.
    This was caused by old application registrations incorrectly defaulting
    to non-confidential.  All existing applications are now properly set as
    confidential clients.  [[#167], [#168] by Emelia Smith]

[#167]: https://github.com/fedify-dev/hollo/issues/167
[#168]: https://github.com/fedify-dev/hollo/pull/168


Version 0.6.1
-------------

Released on June 5, 2025.

 -  Fixed `POST /oauth/token` endpoint rejecting requests with additional
    parameters not required by RFC 6749 but commonly sent by clients.
    The endpoint now gracefully ignores extra parameters like `scope` in
    `authorization_code` requests and `redirect_uri` in `client_credentials`
    requests instead of returning validation errors.
    [[#163], [#164] by Hong Minhee]

[#163]: https://github.com/fedify-dev/hollo/issues/163
[#164]: https://github.com/fedify-dev/hollo/pull/164


Version 0.6.0
-------------

Released on June 5, 2025.

 -  Revamped the environment variables for asset storage configuration.
    [[#115], [#121] by Emelia Smith]

     -  Added `FS_STORAGE_PATH` environment variable, which is required where
        `DRIVE_DISK` is set to `fs`.
     -  Added `STORAGE_URL_BASE` environment variable, which is required.
     -  Deprecated `FS_ASSET_PATH` in favor of `FS_STORAGE_PATH`.
     -  Deprecated `ASSET_URL_BASE` in favor of `STORAGE_URL_BASE`.

 -  Implemented OAuth 2.0 Authorization Code flow with support for access
    grants. This improves the security of the OAuth authorization process by
    separating the authorization code from the access token issuance.
    [[#130] by Emelia Smith]

 -  Hollo now requires the `SECRET_KEY` environment variable to be at least 44
    characters long.  This change ensures sufficient entropy for cryptographic
    operations.  [[#126] by Emelia Smith]

 -  Hollo now lets */.well-known/* and */oauth/* endpoints allow cross origin
    requests which is aligned with those of Mastodon.  [[#126] by Emelia Smith]

 -  Added the `BIND` environment variable to specify the host address to
    listen on.  [[#114], [#120] by Emelia Smith]

 -  The theme color of the profile page is now customizable.  The list of all
    available theme colors can be found in the [*Colors* section] of the Pico
    CSS docs.

 -  You can now sign out from the administration dashboard.
    [[#50], [#122] by Emelia Smith]

 -  On profile page, shared posts are now more visually separated from the
    original posts, and the time of sharing is now shown.  [[#111]]

 -  On profile page, alt texts for images are now expanded within `<details>`.
    [[#99], [#110] by Okuto Oyama]

 -  The `scope` parameter is now optional for `POST /oauth/token` endpoint.

 -  The current version string is displayed at the bottom of the dashboard page.
    [[#136], [#137] by RangHo Lee]

 -  Increased the maximum character limit for posts from 4,096 to 10,000
    characters.

 -  EXIF metadata of attached images are now stripped before storing them
    to prevent privacy leaks.  [[#152] by NTSK]

 -  Code blocks inside Markdown are now highlighted.  The syntax highlighting is
    powered By [Shiki].  See also the [complete list of supported languages].
    [[#149]]

 -  Implemented OAuth 2.0 Proof Key for Code Exchange (PKCE) support with the
    `S256` code challenge method.  This enhances security by preventing
    authorization code interception attacks in the OAuth authorization flow.
    [[#155] by Emelia Smith]

 -  Added support for the `profile` OAuth scope for enhanced user
    authentication. This allows applications to request limited profile
    information using the new `/oauth/userinfo` endpoint and enables the
    `profile` scope to be used with the
    `GET /api/v1/accounts/verify_credentials` endpoint.
    [[#45], [#156] by Emelia Smith]

 -  Made few Mastodon API endpoints publicly accessible without
    authentication so that they behave more similarly to Mastodon:

     -  `GET /api/v1/statuses/:id`
     -  `GET /api/v1/statuses/:id/context`

 -  Upgraded Fedify to 1.5.3 and *@fedify/postgres* to 0.3.0.

 -  The minimum required version of Node.js is now 24.0.0.

[*Colors* section]: https://picocss.com/docs/colors
[Shiki]: https://shiki.style/
[complete list of supported languages]: https://shiki.style/languages
[#45]: https://github.com/fedify-dev/hollo/issues/45
[#50]: https://github.com/fedify-dev/hollo/issues/50
[#99]: https://github.com/fedify-dev/hollo/issues/99
[#110]: https://github.com/fedify-dev/hollo/pull/110
[#111]: https://github.com/fedify-dev/hollo/issues/111
[#114]: https://github.com/fedify-dev/hollo/pull/114
[#115]: https://github.com/fedify-dev/hollo/issues/115
[#120]: https://github.com/fedify-dev/hollo/pull/120
[#121]: https://github.com/fedify-dev/hollo/pull/121
[#122]: https://github.com/fedify-dev/hollo/pull/122
[#126]: https://github.com/fedify-dev/hollo/pull/126
[#130]: https://github.com/fedify-dev/hollo/pull/130
[#136]: https://github.com/fedify-dev/hollo/issues/136
[#137]: https://github.com/fedify-dev/hollo/pull/137
[#149]: https://github.com/fedify-dev/hollo/issues/149
[#152]: https://github.com/fedify-dev/hollo/pull/152
[#155]: https://github.com/fedify-dev/hollo/pull/155
[#156]: https://github.com/fedify-dev/hollo/pull/156


Version 0.5.7
-------------

Released on August 8, 2025.

 -  Upgrade Fedify to 1.4.13, which includes a critical security
    fix [CVE-2025-54888] that addresses an authentication bypass
    vulnerability allowing actor impersonation.  [[CVE-2025-54888]]


Version 0.5.6
-------------

Released on April 29, 2025.

 -  Fixed a bug where voting to a poll which had been shared (boosted) had not
    been sent to the correct recipient.  [[#142]]

 -  Upgrade Fedify to 1.4.10.

[#142]: https://github.com/fedify-dev/hollo/issues/142


Version 0.5.5
-------------

Released on March 23, 2025.

 -  Fixed a bug where private replies were incorrectly delivered to all
    recipients of the original post, regardless of visibility settings.

 -  Improved privacy for direct messages by preventing delivery through
    shared inboxes.


Version 0.5.4
-------------

Released on February 26, 2025.

 -  Fixed a bug where custom emojis in the display name and bio had not been
    rendered correctly from other software including Mitra.

 -  Upgrade Fedify to 1.4.4.


Version 0.5.3
-------------

Released on February 22, 2025.

 -  Fixed a bug where when an account profile had been updated, the `Update`
    activity had been made with no `assertionMethods` field, which had caused
    interoperability issues with Mitra.

 -  Upgrade Fedify to 1.4.3.


Version 0.5.2
-------------

Released on February 20, 2025.

 -  Fixed a bug where the `follows.follower_id` column had not referenced the
    `accounts.id` column.  [[#112]]

 -  Fixed a bug where `GET /api/v1/notifications` had returned server errors
    with some filters.  [[#113]]

 -  Fixed a bug where the federation dashboard had not shown due to server
    errors when an instance had just been set up.

 -  Upgrade Fedify to 1.4.2.

[#112]: https://github.com/fedify-dev/hollo/issues/112
[#113]: https://github.com/fedify-dev/hollo/issues/113


Version 0.5.1
-------------

Released on February 14, 2025.

 -  Fixed a bug where `GET /api/v1/accounts/:id/statuses` had tried to fetch
    remote posts for local accounts.  [[#107]]

[#107]: https://github.com/fedify-dev/hollo/issues/107


Version 0.5.0
-------------

Released on February 12, 2025.

 -  The number of shares and likes became more accurate.

     -  The `Note` objects now have `shares` and `likes` collections with
        their `totalItems` numbers.
     -  When a remote `Note` is persisted, now the `totalItems` numbers of
        `shares` and `likes` are also persisted.
     -  When a `Announce(Note)` or `Undo(Announce(Note))` activity is received,
        now it is forwarded to the followers as well if the activity is signed.

 -  Added [`GET /api/v1/mutes`] API to Mastodon comapatiblity layer.  This API
    returns a list of accounts that are muted by the authenticated user.
    [[#103]]

 -  Added [`GET /api/v1/blocks`] API to Mastodon comapatiblity layer.  This API
    returns a list of accounts that are blocked by the authenticated user.
    [[#103]]

 -  On profile page, backward pagination (newer posts) is now available.
    [[#104], [#105] by Okuto Oyama]

 -  On profile page, images are no more captioned using `<figcaption>` but
    use only `alt` attribute for accessibility.  [[#99], [#100] by Okuto Oyama]

 -  Fixed a style bug where horizontal scrolling occurred when the screen
    size was reduced when there were many custom fields on profile page.
    [[#106] by Okuto Oyama]

 -  Added `ALLOW_HTML` environment variable to allow raw HTML inside Markdown.
    This is useful for allowing users to use broader formatting options outside
    of Markdown, but to avoid XSS attacks, it is still limited to a subset of
    HTML tags and attributes.

 -  On profile page, the favicon is now switched between light and dark mode
    according to the user's preference.  [[#101]]

 -  The `S3_REGION` environment variable became required if `DRIVE_DISK` is set
    to `s3`.  [[#95]]

[`GET /api/v1/mutes`]: https://docs.joinmastodon.org/methods/mutes/#get
[`GET /api/v1/blocks`]: https://docs.joinmastodon.org/methods/blocks/#get
[#95]: https://github.com/fedify-dev/hollo/issues/95
[#100]: https://github.com/fedify-dev/hollo/pull/100
[#101]: https://github.com/fedify-dev/hollo/issues/101
[#103]: https://github.com/fedify-dev/hollo/issues/103
[#104]: https://github.com/fedify-dev/hollo/issues/104
[#105]: https://github.com/fedify-dev/hollo/pull/105
[#106]: https://github.com/fedify-dev/hollo/pull/106


Version 0.4.12
--------------

Released on August 8, 2025.

 -  Upgrade Fedify to 1.3.20, which includes a critical security
    fix [CVE-2025-54888] that addresses an authentication bypass
    vulnerability allowing actor impersonation.  [[CVE-2025-54888]]


Version 0.4.11
--------------

Released on March 23, 2025.

 -  Fixed a bug where private replies were incorrectly delivered to all
    recipients of the original post, regardless of visibility settings.

 -  Improved privacy for direct messages by preventing delivery through
    shared inboxes.


Version 0.4.10
--------------

Released on February 26, 2025.

 -  Fixed a bug where custom emojis in the display name and bio had not been
    rendered correctly from other software including Mitra.

 -  Upgrade Fedify to 1.3.11.


Version 0.4.9
-------------

Released on February 22, 2025.

 -  Fixed a bug where when an account profile had been updated, the `Update`
    activity had been made with no `assertionMethods` field, which had caused
    interoperability issues with Mitra.

 -  Upgrade Fedify to 1.3.10.


Version 0.4.8
-------------

Released on February 20, 2025.

 -  Fixed a bug where the `follows.follower_id` column had not referenced the
    `accounts.id` column.  [[#112]]

 -  Fixed a bug where `GET /api/v1/notifications` had returned server errors
    with some filters.  [[#113]]

 -  Fixed a bug where the federation dashboard had not shown due to server
    errors when an instance had just been set up.

 -  Upgrade Fedify to 1.3.9.


Version 0.4.7
-------------

Released on February 14, 2025.

 -  Fixed a bug where `GET /api/v1/accounts/:id/statuses` had tried to fetch
    remote posts for local accounts.  [[#107]]
 -  Upgrade Fedify to 1.3.8.


Version 0.4.6
-------------

Released on February 1, 2025.

 -  Upgrade Fedify to 1.3.7.

 -  Fixed a bug where `LOG_LEVEL` environment variable had not been respected.

 -  Fixed a bug where when `DRIVE_DISK` is set to `fs` and `FS_ASSET_PATH` is
    set to a relative path, Hollo server had failed to start.


Version 0.4.5
-------------

Released on January 31, 2025.

 -  Fixed a bug where the migration dashboard had not been shown correctly
    when the aliases of the account contained an actor whose the server was
    unreachable.  [[#98]]

 -  Fixed a bug where Hollo posts had included unintended extra line breaks
    on Iceshrimp.  [[#88]]

 -  Fixed a bug where importing emojis from remote servers had failed when
    some shortcodes were already in use.  [[#102]]

 -  Upgrade Fedify to 1.3.6.

[#88]: https://github.com/fedify-dev/hollo/issues/88
[#98]: https://github.com/fedify-dev/hollo/issues/98
[#102]: https://github.com/fedify-dev/hollo/issues/102


Version 0.4.4
-------------

Released on January 21, 2025.

 -  Upgrade Fedify to 1.3.4, which includes
    [security fixes][@fedify-dev/fedify#200]. [[CVE-2025-23221]]

[@fedify-dev/fedify#200]: https://github.com/fedify-dev/fedify/discussions/200
[CVE-2025-23221]: https://github.com/fedify-dev/fedify/security/advisories/GHSA-c59p-wq67-24wx


Version 0.4.3
-------------

Released on January 11, 2025.

 -  Fixed a bug where mutes with duration had not been expired correctly.
    [[#92]]
 -  Fixed a bug where importing follows from CSV generated by Iceshrimp had
    failed.  [[#85]]

[#85]: https://github.com/fedify-dev/hollo/issues/85
[#92]: https://github.com/fedify-dev/hollo/issues/92


Version 0.4.2
-------------

Released on December 31, 2024.

 -  Prefer IPv6 to IPv4 addresses when connecting to remote servers.


Version 0.4.1
-------------

Released on December 31, 2024.

 -  Upgrade Fedify to 1.3.3.

 -  Fixed an interoperability issue with GoToSocial.


Version 0.4.0
-------------

Released on December 30, 2024.

 -  Hollo is now powered by Node.js 23+ instead of Bun for more efficient
    memory usage.

 -  Added an experimental feature flag `TIMELINE_INBOXES` to store all posts
    visible to your timeline in the database, rather than filtering them
    in real-time as they are displayed.  This is useful for relatively
    larger instances with many incoming posts, but as of now it may have
    several bugs.  It is expected to be the default behavior in the future
    after it is stabilized.

 -  Now you can import and export your data from the administration dashboard
    in CSV format: follows, lists, accounts you muted, accounts you blocked,
    and bookmarks.

 -  You can now make your profile [`discoverable`].

 -  The profile page now shows a user's cover image if they have one.

 -  Added `GET /api/v1/statuses/:id/reblogged_by` API to Mastodon comapatiblity
    layer.  This API returns a list of accounts that have shared a post.

 -  Fixed a bug where a server error occurred when an invalid UUID was input via
    URL or form data.  [[#65]]

 -  Fixed a bug where the same post could be shared multiple times by the same
    account.

 -  Added `LOG_FILE` environment variable to specify the file path to write
    structured logs.  The logs are written in JSON Lines format.

 -  Improved the performance of recipients gathering during sending activities.

 -  For the sake of concision, now log sink for Sentry is removed.

[`discoverable`]: https://docs.joinmastodon.org/spec/activitypub/#discoverable
[#65]: https://github.com/fedify-dev/hollo/issues/65


Version 0.3.11
--------------

Released on August 8, 2025.

 -  Upgrade Fedify to 1.3.20, which includes a critical security
    fix [CVE-2025-54888] that addresses an authentication bypass
    vulnerability allowing actor impersonation.  [[CVE-2025-54888]]


Version 0.3.10
--------------

Released on March 23, 2025.

 -  Fixed a bug where private replies were incorrectly delivered to all
    recipients of the original post, regardless of visibility settings.

 -  Improved privacy for direct messages by preventing delivery through
    shared inboxes.


Version 0.3.9
-------------

Released on February 26, 2025.

 -  Fixed a bug where custom emojis in the display name and bio had not been
    rendered correctly from other software including Mitra.

 -  Upgrade Fedify to 1.3.11.


Version 0.3.8
-------------

Released on February 22, 2025.

 -  Fixed a bug where when an account profile had been updated, the `Update`
    activity had been made with no `assertionMethods` field, which had caused
    interoperability issues with Mitra.

 -  Upgrade Fedify to 1.3.10.


Version 0.3.7
-------------

Released on February 14, 2025.

 -  Fixed a bug where `GET /api/v1/accounts/:id/statuses` had tried to fetch
    remote posts for local accounts.  [[#107]]
 -  Upgrade Fedify to 1.3.8.


Version 0.3.6
-------------

Released on January 21, 2025.

 -  Upgrade Fedify to 1.3.4, which includes
    [security fixes][@fedify-dev/fedify#200]. [[CVE-2025-23221]]


Version 0.3.5
-------------

Released on December 28, 2024.

 -  Fixed a bug where validation check for the account username had not been
    performed correctly.  [[#80]]

 -  Documented the `TZ` environment variable.  [[#82]]

[#80]: https://github.com/fedify-dev/hollo/issues/80
[#82]: https://github.com/fedify-dev/hollo/issues/82


Version 0.3.4
-------------

Released on December 20, 2024.

 -  Fixed a bug where deleting a post had not been propagated to the
    peers.


Version 0.3.3
-------------

Released on December 19, 2024.

 -  Fixed a bug where generated thumbnails had been cropped incorrectly
    if the original image had not the EXIF orientation metadata.  [[#76]]

[#76]: https://github.com/fedify-dev/hollo/issues/76


Version 0.3.2
-------------

Released on December 18, 2024.

 -  Fixed a bug where generated thumbnails had not copied the EXIF orientation
    metadata from the original image.  [[#76]]

 -  Fixed a bug where looking up remote Hubzilla actors and objects had failed.
    [[#78]]

 -  Upgrade Fedify to 1.3.2.

[#78]: https://github.com/fedify-dev/hollo/issues/78


Version 0.3.1
-------------

Released on December 13, 2024.

 -  Fixed a bug where `Undo(Like)` activities on a `Question` object had not
    been handled correctly.

 -  Fixed a bug where `EmojiReact` activities on a `Question` object had not
    been handled correctly.

 -  Fixed a bug where `Undo(EmojiReact)` activities on a `Question` object had
    not been handled correctly.


Version 0.3.0
-------------

Released on December 1, 2024.

 -  Added support for local filesystem storage for media files.
    You can now configure `DRIVE_DISK=fs` and `FS_ASSET_PATH` to store media
    files in the local filesystem.  [[#59]]

     -  Added `DRIVE_DISK` environment variable.
     -  Added `FS_ASSET_PATH` environment variable.
     -  Added `ASSET_URL_BASE` environment variable to replace `S3_URL_BASE`.
     -  Deprecated `S3_URL_BASE` environment variable in favor of
        `ASSET_URL_BASE`.

 -  Added support for Sentry.

     -  Added `SENTRY_DSN` environment variable.

 -  Added pagination to the profile page.  [[#40]]

 -  Upgrade Fedify to 1.3.0.

[#40]: https://github.com/fedify-dev/hollo/issues/40
[#59]: https://github.com/fedify-dev/hollo/pull/59


Version 0.2.4
-------------

Released on December 13, 2024.

 -  Fixed a bug where `Undo(Like)` activities on a `Question` object had not
    been handled correctly.

 -  Fixed a bug where `EmojiReact` activities on a `Question` object had not
    been handled correctly.

 -  Fixed a bug where `Undo(EmojiReact)` activities on a `Question` object had
    not been handled correctly.


Version 0.2.3
-------------

Released on November 22, 2024.

 -  Fixed a bug where followees and followers that had not been approved
    follow requests had been shown in the followees and followers lists.

 -  Fixed a bug where followees and followers had been listed in the wrong
    order in the followees and followers lists.  [[#71]]

 -  Upgrade Fedify to 1.2.7.

[#71]: https://github.com/fedify-dev/hollo/issues/71


Version 0.2.2
-------------

Released on November 7, 2024.

 -  Fixed a bug where replies without mention had not shown up in
    the notifications.  [[#62]]

[#62]: https://github.com/fedify-dev/hollo/issues/62


Version 0.2.1
-------------

Released on November 4, 2024.

 -  Fixed a bug where posts from some ActivityPub software (e.g., Misskey,
    Sharkey, Akkoma) had empty `url` fields, causing them to be displayed
    incorrectly in client apps.  [[#58]]

[#58]: https://github.com/fedify-dev/hollo/issues/58


Version 0.2.0
-------------

Released on November 3, 2024.

 -  Dropped support for Redis.

 -  Added two-factor authentication support.  [[#38]]

 -  Custom emojis now can be deleted from the administration dashboard.

 -  Renamed the *Data* menu from the administration dashboard to *Federation*.

     -  Now posts also can be force-refreshed.
     -  Now the number of messages in the task queue is shown.

 -  Added support for reporting remote accounts and posts.
    [[#41] by Emelia Smith]

 -  Improved alignment on Mastodon API changes about OAuth and apps.
    [[#43] by Emelia Smith]

     -  `GET /api/v1/apps/verify_credentials` no longer requires `read` scope,
        just a valid access token (or client credential).
     -  `POST /api/v1/apps` now supports multiple redirect URIs.
     -  `redirect_uri` is deprecated, but software may still rely on it until
        they switch to `redirect_uris`.
     -  Expose `redirect_uri`, `redirect_uris`, and `scopes` to verify
        credentials for apps.

 -  Added support for RFC 8414 for OAuth Authorization Server metadata endpoint.
    [[#47] by Emelia Smith]

 -  On creating a new account, the user now can choose to follow the official
    Hollo account.

 -  Added a favicon.

 -  Added `PORT` and `ALLOW_PRIVATE_ADDRESS` environment variables.
    [[#53] by Helge Krueger]

[#38]: https://github.com/fedify-dev/hollo/issues/38
[#41]: https://github.com/fedify-dev/hollo/pull/41
[#43]: https://github.com/fedify-dev/hollo/pull/43
[#47]: https://github.com/fedify-dev/hollo/pull/47
[#53]: https://github.com/fedify-dev/hollo/pull/53


Version 0.1.7
-------------

Released on November 4, 2024.

 -  Fixed a bug where posts from some ActivityPub software (e.g., Misskey,
    Sharkey, Akkoma) had empty `url` fields, causing them to be displayed
    incorrectly in client apps.  [[#58]]


Version 0.1.6
-------------

Released on October 30, 2024.

 -  Fixed a bug where followers-only posts from accounts that had had set
    their follower lists to private had been recognized as direct messages.
    Even after upgrading to this version, such accounts need to be
    force-refreshed from the administration dashboard to fix the issue.

 -  Fixed the federated (public) timeline showing the shared posts from
    the blocked or muted accounts.

 -  Fixed the list timeline showing the shared posts from the blocked or muted
    accounts.


Version 0.1.5
-------------

Released on October 30, 2024.

 -  Fixed the profile page showing the shared posts from the blocked or muted
    accounts.


Version 0.1.4
-------------

Released on October 30, 2024.

 -  Fixed the home timeline showing the shared posts from the blocked or muted
    accounts.


Version 0.1.3
-------------

Released on October 27, 2024.

 -  Fixed incorrect handling of relative path URIs in `Link` headers with
    `rel=alternate`.  This caused inoperability with some software such as
    GoToSocial.
 -  It now sends `Delete(Person)` activity to followees besides followers
    when a user deletes their account.


Version 0.1.2
-------------

Released on October 24, 2024.

 -  Fixed the last page in the profile using Moshidon leading to infinite
    pagination.  [[#48] by  Emelia Smith]

[#48]: https://github.com/fedify-dev/hollo/issues/48


Version 0.1.1
-------------

Released on October 24, 2024.

 -  Upgrade Fedify to 1.1.1.


Version 0.1.0
-------------

Released on October 22, 2024.  Initial release.

<!-- cSpell: ignore Hyeonseo -->
