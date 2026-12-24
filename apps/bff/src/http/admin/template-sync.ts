/*
 * Licensed to the Apache Software Foundation (ASF) under one or more
 * contributor license agreements.  See the NOTICE file distributed with
 * this work for additional information regarding copyright ownership.
 * The ASF licenses this file to You under the Apache License, Version 2.0
 * (the "License"); you may not use this file except in compliance with
 * the License.  You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * Template sync surface for the admin pages.
 *
 *   GET  /api/admin/templates/sync-status           — full merged map
 *                                                     (bundled + remote +
 *                                                     status per name).
 *                                                     Pages render banners
 *                                                     and per-row diffs
 *                                                     from this body.
 *
 *   POST /api/admin/templates/:name/push-bundled    — operator wants the
 *                                                     bundled copy of this
 *                                                     template to overwrite
 *                                                     what OAP has. 409 if
 *                                                     OAP unreachable;
 *                                                     forces a resync on
 *                                                     success.
 *
 *   POST /api/admin/templates/save                  — write a template
 *                                                     (Save in the admin
 *                                                     UI). Body: { name,
 *                                                     content }. PUTs the
 *                                                     envelope to OAP. 409
 *                                                     when OAP unreachable
 *                                                     (the UI banner should
 *                                                     have prevented this
 *                                                     call, but verify
 *                                                     server-side).
 *
 *   POST /api/admin/templates/resync                — invalidate the 30s
 *                                                     cache; the next
 *                                                     bundle pull triggers
 *                                                     a fresh OAP probe.
 *
 * Content is checked where it is PUBLISHED and nowhere earlier — `save`,
 * `:name/push-bundled` and `sync-all` are the routes that make a template
 * visible to everyone, while the editor's draft lives in the browser and is
 * meant to be half-authored. All three run {@link publishIssues}: the identity
 * rule (the row must be readable AS what it contains) and then the kind's own
 * schema. The bundled pushes run it too, because the container's
 * `bundled_templates/` directory is documented as replaceable, so what they
 * read off disk is not necessarily what CI validated. All of them answer 400
 * `invalid_content` with the same issue list (`sync-all` reports per row, in
 * `failed`).
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodError, ZodType } from 'zod';
import type { UITemplateClient } from '@skywalking-horizon-ui/api-client';
import { TRACE_STORES } from '@skywalking-horizon-ui/api-client';
import type { AuthDeps } from '../../user/middleware.js';
import { requireAuth } from '../../user/middleware.js';
import { sessionHasVerb } from '../../rbac/policy.js';
import { overlayFindings } from '../../i18n/overlay-check.js';
import {
  templateVerbs,
  canReadTemplateRow,
  TEMPLATE_READ_VERBS,
  TEMPLATE_WRITE_VERBS,
} from '../../rbac/template-verbs.js';
import {
  createAndConfirm,
  updateAndConfirm,
  updateEnabledAndConfirm,
  disableAndConfirm,
  WriteNotVisibleError,
  getSyncStatus,
  resync,
  type SyncStatus,
  type TemplateProblem,
} from '../../logic/templates/sync.js';
import { issuePath } from '../../logic/templates/read-check.js';
import { iterateBundledTemplates } from '../../logic/templates/aggregator.js';
import {
  buildEnvelope,
  buildOverlayEnvelope,
  formatName,
  formatOverlayName,
  parseEnvelope,
  parseName,
  serializeEnvelope,
  type TemplateKind,
} from '../../logic/templates/names.js';
import { getLayerOverlay, getOverviewOverlay, isLocale } from '../../i18n/index.js';
import { infra3dConfigIssues } from '../../logic/infra-3d/validate.js';
import { linkDomainIssue } from '../../util/link-policy.js';
import {
  alertTemplateSchemaFor,
  layerCrossRefIssues,
  layerTemplatePushSchema,
  overviewTemplatePushSchema,
  themeTemplateSchema,
  timeDefaultsTemplateSchema,
  widgetEntries,
} from '../../logic/templates/bundled-schema.js';
import { templateIdentityIssue } from '../../logic/templates/identity.js';
import { logger } from '../../logger.js';

export interface TemplateSyncAdminDeps extends AuthDeps {
  uiTemplateClient: () => UITemplateClient;
}

export function registerTemplateSyncAdminRoutes(
  app: FastifyInstance,
  deps: TemplateSyncAdminDeps,
): void {
  const auth = requireAuth(deps);

  /** 401/403 for a row the caller may not act on, else null. The routes below
   *  are policy-gated 'auth' because one URL serves six independently-grantable
   *  pages; the row's kind picks the verb. */
  function denyRow(
    req: FastifyRequest,
    reply: FastifyReply,
    parsed: { kind: TemplateKind; locale?: string },
    action: 'read' | 'write',
  ): boolean {
    const session = req.session;
    if (!session) {
      reply.code(401).send({ error: 'unauthenticated' });
      return true;
    }
    const verb = templateVerbs(parsed.kind, parsed.locale)[action];
    if (!sessionHasVerb(deps.config.current, session, verb)) {
      reply.code(403).send({ error: 'permission_denied', verb });
      return true;
    }
    return false;
  }

  /** The kinds this caller may read, as a row predicate. */
  function readableRow(req: FastifyRequest): (r: { kind: TemplateKind; locale?: string }) => boolean {
    const session = req.session;
    const cfg = deps.config.current;
    return (r) => canReadTemplateRow(cfg, session, r);
  }

  /** Holding NO template write verb means no bulk push. Per-row authority
   *  still decides which rows move; this only stops a caller who can write
   *  nothing at all from receiving a success it did not earn. */
  function denyWithoutAnyTemplateWrite(
    req: FastifyRequest,
    reply: FastifyReply,
    kind?: TemplateKind,
  ): boolean {
    const session = req.session;
    if (!session) {
      reply.code(401).send({ error: 'unauthenticated' });
      return true;
    }
    const cfg = deps.config.current;
    // Name the verb the caller's own request needed, when the body scoped it
    // to one kind — reporting a fixed verb sends an operator to the wrong
    // permission. Unscoped, no single verb is the answer, so say the one that
    // would let the batch start.
    const wanted = kind ? [templateVerbs(kind).write] : TEMPLATE_WRITE_VERBS;
    if (!wanted.some((v) => sessionHasVerb(cfg, session, v))) {
      reply.code(403).send({ error: 'permission_denied', verb: wanted[0] });
      return true;
    }
    return false;
  }

  /** Holding NO template read verb means no Dashboard-setup page at all. */
  function denyWithoutAnyTemplateRead(req: FastifyRequest, reply: FastifyReply): boolean {
    const session = req.session;
    if (!session) {
      reply.code(401).send({ error: 'unauthenticated' });
      return true;
    }
    const cfg = deps.config.current;
    if (!TEMPLATE_READ_VERBS.some((v) => sessionHasVerb(cfg, session, v))) {
      reply.code(403).send({ error: 'permission_denied', verb: TEMPLATE_READ_VERBS[0] });
      return true;
    }
    return false;
  }

  app.get(
    '/api/admin/templates/sync-status',
    { preHandler: auth },
    async (req: FastifyRequest, reply: FastifyReply) => {
      // `?force=true` bypasses the 30s sync cache and re-reads OAP
      // before responding. Admin views pass this so the operator sees
      // their own writes reflected without having to hit the explicit
      // "refresh from remote" button — config edits should always see
      // fresh state. The render-side bundle endpoint stays cached.
      // A caller with no template read verb is refused rather than answered
      // with an empty store — the two would otherwise look identical, and
      // "there is nothing here" is the more misleading of the two.
      if (denyWithoutAnyTemplateRead(req, reply)) return;
      const force = (req.query as { force?: string })?.force === 'true';
      if (force) resync();
      const status = await loadStatus(deps);
      return reply.send(filterStatusToReadable(status, readableRow(req)));
    },
  );

  app.post(
    '/api/admin/templates/resync',
    { preHandler: auth },
    async (req: FastifyRequest, reply: FastifyReply) => {
      if (denyWithoutAnyTemplateRead(req, reply)) return;
      resync();
      const status = await loadStatus(deps);
      return reply.send(filterStatusToReadable(status, readableRow(req)));
    },
  );

  /* GET /api/admin/templates/:name/i18n/:locale — fetch translation
   * overlays for a template + locale. Returns both:
   *   - `disk`: sibling `*.i18n.<lang>.json` shipped with the BFF (seed
   *     translations the codebase carries).
   *   - `oap`:  per-locale overlay row on OAP at `<name>.i18n.<locale>`
   *     (translations the operator has pushed).
   * The Translations editor merges these to populate its draft (OAP
   * wins per-leaf, disk fills the gaps). Both are `null` for English
   * or when the relevant source is missing. */
  app.get<{ Params: { name: string; locale: string } }>(
    '/api/admin/templates/:name/i18n/:locale',
    { preHandler: auth },
    async (req, reply) => {
      const { name, locale } = req.params;
      if (!isLocale(locale)) {
        return reply.code(400).send({
          code: 'invalid_locale',
          message: `unsupported locale: ${locale}`,
        });
      }
      const parsed = parseName(name);
      if (!parsed || parsed.locale !== undefined) {
        return reply.code(400).send({
          code: 'invalid_template_name',
          message: `expected source-row name horizon.<overview|layer|alert>.<key>, got ${JSON.stringify(name)}`,
        });
      }
      let disk: unknown = null;
      if (parsed.kind === 'layer') disk = getLayerOverlay(parsed.key, locale);
      else if (parsed.kind === 'overview') disk = getOverviewOverlay(parsed.key, locale);

      // OAP overlay row — look it up via fresh sync. We don't resync()
      // unconditionally; the bundle's 30s cache is usually warm and the
      // operator can hit the refresh button if they need fresher state.
      let oap: unknown = null;
      // An invalid overlay is not handed to the editor as a draft to build on:
      // the page lists its problems instead, and it is disabled before the
      // locale is edited again.
      let oapProblems: TemplateProblem[] | undefined;
      try {
        const status = await loadStatus(deps);
        const overlayName = formatOverlayName(parsed.kind as TemplateKind, parsed.key, locale);
        const row = status.rows.find(
          (r) => r.name === overlayName && r.remote && !r.remote.disabled,
        );
        if (row?.status === 'invalid') {
          oapProblems = row.problems ?? [];
        } else if (row?.remote) {
          const env = parseEnvelope(row.remote.configuration);
          if (env) oap = env.content;
        }
      } catch (err) {
        logger.warn({ err: errMsg(err), name, locale }, 'failed to read OAP overlay row');
      }

      return reply.send({ disk, oap, ...(oapProblems ? { oapProblems } : {}) });
    },
  );

  /* POST /api/admin/templates/save-translation — push the operator's
   * translation overlay for ONE locale, as a sibling row on OAP. The
   * body's `content` is the overlay map (source-shape mirror). The
   * source row at `<name>` is not touched.
   *
   * Body: { name: '<source row name>', locale: '<bcp-47>', content: <overlay> }
   */
  app.post<{
    Body: { name?: string; locale?: string; content?: unknown };
  }>('/api/admin/templates/save-translation', { preHandler: auth }, async (req, reply) => {
    const { name, locale, content } = req.body ?? {};
    if (typeof name !== 'string' || typeof locale !== 'string' || content === undefined) {
      return reply.code(400).send({
        code: 'invalid_save_body',
        message: 'body must be { name: string, locale: string, content: object }',
      });
    }
    if (!isLocale(locale)) {
      return reply.code(400).send({
        code: 'invalid_locale',
        message: `unsupported locale: ${locale}`,
      });
    }
    if (locale === 'en') {
      return reply.code(400).send({
        code: 'invalid_locale',
        message: 'English has no overlay row; edit the source template directly',
      });
    }
    const parsed = parseName(name);
    if (!parsed || parsed.locale !== undefined) {
      return reply.code(400).send({
        code: 'invalid_template_name',
        message: `expected source-row name horizon.<overview|layer|alert>.<key>, got ${JSON.stringify(name)}`,
      });
    }
    resync(); // fresh OAP read before deciding create-vs-update
    const status = await loadStatus(deps);
    if (status.unreachable) {
      return reply.code(409).send({
        code: 'oap_unreachable',
        message: 'OAP admin port unreachable — translations are read-only',
      });
    }
    // `translation:write` means wording. The runtime merger replaces any string
    // leaf at a matching path, so an unchecked overlay could rewrite a layer
    // key, a widget type or an MQE expression — structure and queries. Hold it
    // to the same allowlist the bundled catalogs are validated against, using
    // the source row this overlay will actually merge into.
    const sourceRow = status.rows.find((r) => r.name === name && r.locale === undefined);
    const sourceCfg = sourceRow?.remote?.configuration ?? sourceRow?.bundled?.configuration ?? null;
    const sourceEnv = sourceCfg ? parseEnvelope(sourceCfg) : null;
    if (!sourceEnv) {
      return reply.code(409).send({
        code: 'source_template_unreadable',
        message: `no readable source template for ${name}; an overlay cannot be validated without it`,
      });
    }
    const overlayIssues = overlayFindings(sourceEnv.content, content);
    if (overlayIssues.length > 0) {
      return reply.code(400).send({
        code: 'invalid_overlay',
        message: 'overlay may only translate allowlisted text fields of its source template',
        issues: overlayIssues.map((f) => `${f.path || '(root)'}: ${f.message}`),
      });
    }
    const envelope = buildOverlayEnvelope(parsed.kind as TemplateKind, parsed.key, locale, content);
    if (refuseOverInvalid(status, envelope.name, reply)) return;
    const configuration = serializeEnvelope(envelope);
    const existing = status.rows.find((r) => r.name === envelope.name);
    try {
      if (existing?.remote) {
        await updateEnabledAndConfirm(deps.uiTemplateClient(), existing.remote.id, configuration, logger);
      } else {
        await createAndConfirm(deps.uiTemplateClient(), configuration, logger);
      }
      resync();
      const fresh = await loadStatus(deps);
      return reply.send(filterStatusToReadable(fresh, readableRow(req)));
    } catch (err) {
      if (err instanceof WriteNotVisibleError) {
        logger.warn({ name: envelope.name, id: err.id }, 'save-translation propagation timeout');
        return reply.code(504).send({
          code: 'oap_propagation_timeout',
          message: err.message,
          id: err.id,
        });
      }
      logger.warn({ err: errMsg(err), name: envelope.name }, 'save-translation to OAP failed');
      return reply.code(502).send({
        code: 'oap_write_failed',
        message: errMsg(err),
      });
    }
  });

  /* POST /api/admin/templates/delete-translation — soft-delete a
   * per-locale overlay row so the locale falls back to the disk
   * catalog. OAP has no hard delete; we disable the row. */
  app.post<{
    Body: { name?: string; locale?: string };
  }>('/api/admin/templates/delete-translation', { preHandler: auth }, async (req, reply) => {
    const { name, locale } = req.body ?? {};
    if (typeof name !== 'string' || typeof locale !== 'string') {
      return reply.code(400).send({
        code: 'invalid_body',
        message: 'body must be { name: string, locale: string }',
      });
    }
    const parsed = parseName(name);
    if (!parsed || parsed.locale !== undefined) {
      return reply.code(400).send({
        code: 'invalid_template_name',
        message: `expected source-row name horizon.<overview|layer|alert>.<key>, got ${JSON.stringify(name)}`,
      });
    }
    if (!isLocale(locale) || locale === 'en') {
      return reply.code(400).send({
        code: 'invalid_locale',
        message: `unsupported locale: ${locale}`,
      });
    }
    resync();
    const status = await loadStatus(deps);
    if (status.unreachable) {
      return reply.code(409).send({
        code: 'oap_unreachable',
        message: 'OAP admin port unreachable — translations are read-only',
      });
    }
    const overlayName = formatOverlayName(parsed.kind as TemplateKind, parsed.key, locale);
    const existing = status.rows.find((r) => r.name === overlayName);
    if (!existing?.remote || existing.remote.disabled) {
      // Nothing to do — disk fallback already in effect.
      return reply.send(filterStatusToReadable(status, readableRow(req)));
    }
    try {
      await disableAndConfirm(deps.uiTemplateClient(), existing.remote.id, logger);
      resync();
      const fresh = await loadStatus(deps);
      return reply.send(filterStatusToReadable(fresh, readableRow(req)));
    } catch (err) {
      if (err instanceof WriteNotVisibleError) {
        return reply.code(504).send({
          code: 'oap_propagation_timeout',
          message: err.message,
          id: err.id,
        });
      }
      logger.warn({ err: errMsg(err), name: overlayName }, 'delete-translation failed');
      return reply.code(502).send({
        code: 'oap_write_failed',
        message: errMsg(err),
      });
    }
  });

  app.post<{
    Params: { name: string };
  }>(
    '/api/admin/templates/:name/push-bundled',
    { preHandler: auth },
    async (req, reply) => {
      const { name } = req.params;
      const parsed = parseName(name);
      if (!parsed) {
        return reply.code(400).send({
          code: 'invalid_template_name',
          message: `expected horizon.<overview|layer|alert>.<key>, got ${JSON.stringify(name)}`,
        });
      }
      if (denyRow(req, reply, parsed, 'write')) return;
      resync(); // bypass the 30 s sync cache so create/update is decided on fresh OAP state
      const status = await loadStatus(deps);
      if (status.unreachable) {
        return reply.code(409).send({
          code: 'oap_unreachable',
          message: 'OAP admin port unreachable — templates are read-only',
        });
      }
      // Which row would this update? A duplicated name resolves to the one row
      // Horizon renders, so the push would land on that copy and leave the twin
      // holding whatever it held. Horizon never resolves a duplicate, so refuse
      // and name the rows rather than write into an ambiguous name.
      const pushConflict = status.conflicts.find((c) => c.name === name);
      if (pushConflict) {
        return reply.code(409).send({
          code: 'template_name_conflicted',
          message:
            `"${name}" is stored on ${pushConflict.enabledIds.length} enabled OAP rows ` +
            `(${pushConflict.enabledIds.join(', ')}). A push would update only the copy Horizon renders ` +
            'and leave the other in place. Retire the copies you do not want on OAP first.',
          enabledIds: pushConflict.enabledIds,
        });
      }
      if (refuseOverInvalid(status, name, reply)) return;
      const row = status.rows.find((r) => r.name === name);
      if (!row?.bundled) {
        return reply.code(404).send({
          code: 'no_bundled',
          message: `no bundled template for ${name} — nothing to push`,
        });
      }
      const bundledIssues = bundledPushIssues(row, deps.config.current.security.trustedLinkDomains);
      if (bundledIssues) {
        return reply.code(400).send({ code: 'invalid_content', issues: bundledIssues });
      }
      try {
        if (row.remote) {
          await updateEnabledAndConfirm(deps.uiTemplateClient(), row.remote.id, row.bundled.configuration, logger);
        } else {
          await createAndConfirm(deps.uiTemplateClient(), row.bundled.configuration, logger);
        }
        resync();
        const fresh = await loadStatus(deps);
        return reply.send(filterStatusToReadable(fresh, readableRow(req)));
      } catch (err) {
        if (err instanceof WriteNotVisibleError) {
          logger.warn({ name, id: err.id }, 'push-bundled propagation timeout');
          return reply.code(504).send({
            code: 'oap_propagation_timeout',
            message: err.message,
            id: err.id,
          });
        }
        logger.warn({ err: errMsg(err), name }, 'push-bundled to OAP failed');
        return reply.code(502).send({
          code: 'oap_write_failed',
          message: errMsg(err),
        });
      }
    },
  );

  // Sync-all: push the bundled copy of every template that differs from
  // OAP (status `diverged`) or is absent from OAP (status
  // `bundled-fallback`) in one batch. Optionally scoped to a single
  // `kind` so the layer / overview admin pages each sync only their own
  // family. The caller is expected to have confirmed the operation (the
  // UI shows the affected list first); this route re-derives the diff
  // set server-side so a stale UI can't push something already in sync.
  app.post<{
    Body: { kind?: TemplateKind };
  }>('/api/admin/templates/sync-all', { preHandler: auth }, async (req, reply) => {
    const kind = req.body?.kind;
    if (denyWithoutAnyTemplateWrite(req, reply, kind)) return;
    resync(); // ensure the diff set comes from a fresh OAP read
    const status = await loadStatus(deps);
    if (status.unreachable) {
      return reply.code(409).send({
        code: 'oap_unreachable',
        message: 'OAP admin port unreachable — templates are read-only',
      });
    }
    const candidates = status.rows.filter(
      (r) =>
        (!kind || r.kind === kind) &&
        !!r.bundled &&
        (r.status === 'diverged' || r.status === 'bundled-fallback'),
    );
    // Bulk push spans kinds, so authority is decided per row. A row the caller
    // cannot write is REPORTED as skipped rather than dropped: a batch that
    // silently does less than it says is how an operator concludes a template
    // is in sync when it never moved.
    const session = req.session;
    if (!session) return reply.code(401).send({ error: 'unauthenticated' });
    const cfg = deps.config.current;
    // Read AND write. Write alone would let a caller push — and, through
    // `synced` / `failed`, enumerate — rows it may not even look at, turning a
    // bulk action into a listing of a surface it has no read on.
    const readable = readableRow(req);
    const targets = candidates.filter(
      (r) => readable(r) && sessionHasVerb(cfg, session, templateVerbs(r.kind, r.locale).write),
    );
    const skipped = candidates
      .filter((r) => !targets.includes(r) && readable(r))
      .map((r) => ({ name: r.name, verb: templateVerbs(r.kind, r.locale).write }));
    const synced: string[] = [];
    const failed: Array<{ name: string; error: string }> = [];
    for (const row of targets) {
      // One unpublishable template doesn't sink the batch — it is reported like
      // any other per-row failure and the rest of the set still syncs.
      const bundledIssues = bundledPushIssues(row, deps.config.current.security.trustedLinkDomains);
      if (bundledIssues) {
        logger.warn({ name: row.name, issues: bundledIssues }, 'sync-all skipped invalid bundled content');
        failed.push({ name: row.name, error: `invalid content — ${bundledIssues.join('; ')}` });
        continue;
      }
      try {
        if (row.remote) {
          await updateAndConfirm(deps.uiTemplateClient(), row.remote.id, row.bundled!.configuration, logger);
        } else {
          await createAndConfirm(deps.uiTemplateClient(), row.bundled!.configuration, logger);
        }
        synced.push(row.name);
      } catch (err) {
        logger.warn({ err: errMsg(err), name: row.name }, 'sync-all push failed');
        failed.push({ name: row.name, error: errMsg(err) });
      }
    }
    resync();
    const fresh = await loadStatus(deps);
    return reply.send({ ...filterStatusToReadable(fresh, readableRow(req)), synced, failed, skipped });
  });


  app.post<{
    Body: {
      name?: string;
      content?: unknown;
    };
  }>('/api/admin/templates/save', { preHandler: auth }, async (req, reply) => {
    const { name, content } = req.body ?? {};
    if (typeof name !== 'string' || content === undefined) {
      return reply.code(400).send({
        code: 'invalid_save_body',
        message: 'body must be { name: string, content: object }',
      });
    }
    const parsed = parseName(name);
    if (!parsed) {
      return reply.code(400).send({
        code: 'invalid_template_name',
        message: `expected horizon.<overview|layer|alert>.<key>, got ${JSON.stringify(name)}`,
      });
    }
    // An overlay name here would authorize as `translation:write` and then be
    // written as its SOURCE row, because buildEnvelope below re-derives the
    // name from kind+key and drops the locale. Overlays have their own route.
    if (parsed.locale !== undefined) {
      return reply.code(400).send({
        code: 'invalid_template_name',
        message: 'translation overlays are saved through /api/admin/templates/save-translation',
      });
    }
    // Per-row write authority (route is gated `auth`; the real verb check is
    // here, before any validation or OAP write). One URL serves all six
    // Dashboard-setup pages, so the row's kind — and whether it is a
    // translation overlay — picks the verb. See rbac/template-verbs.ts.
    if (denyRow(req, reply, parsed, 'write')) return;
    // Identity + per-kind content validation. The envelope machinery is
    // content-opaque, so this is the only place a stored row is held to the
    // shape (and the name) its readers depend on.
    const problems = publishProblems(
      parsed.kind as TemplateKind,
      parsed.key,
      content,
      deps.config.current.security.trustedLinkDomains,
    );
    if (problems.length > 0) {
      return reply.code(400).send({ code: 'invalid_content', issues: problems.map(formatProblem), problems });
    }
    // The 3D-map's metric fan-out moved to horizon.yaml
    // (performance.bulk.infra3d) and the config endpoint injects the live value
    // at READ time. Strip any `pipeline` the payload still carries before it is
    // persisted — otherwise the saved row keeps a block the bundled default no
    // longer has and the template shows `diverged` forever (the sync compare is
    // byte-exact).
    if (parsed.kind === 'infra-3d' && content && typeof content === 'object') {
      delete (content as Record<string, unknown>).pipeline;
    }
    resync(); // fresh OAP read before deciding create-vs-update — peers / past races shouldn't leave us writing duplicates
    const status = await loadStatus(deps);
    if (status.unreachable) {
      return reply.code(409).send({
        code: 'oap_unreachable',
        message: 'OAP admin port unreachable — templates are read-only',
      });
    }
    if (refuseOverInvalid(status, name, reply)) return;
    const envelope = buildEnvelope(parsed.kind as TemplateKind, parsed.key, content);
    const configuration = serializeEnvelope(envelope);
    const existing = status.rows.find((r) => r.name === name);
    try {
      if (existing?.remote) {
        await updateEnabledAndConfirm(deps.uiTemplateClient(), existing.remote.id, configuration, logger);
      } else {
        await createAndConfirm(deps.uiTemplateClient(), configuration, logger);
      }
      resync();
      const fresh = await loadStatus(deps);
      return reply.send(filterStatusToReadable(fresh, readableRow(req)));
    } catch (err) {
      if (err instanceof WriteNotVisibleError) {
        logger.warn({ name, id: err.id }, 'save propagation timeout');
        return reply.code(504).send({
          code: 'oap_propagation_timeout',
          message: err.message,
          id: err.id,
        });
      }
      logger.warn({ err: errMsg(err), name }, 'save to OAP failed');
      return reply.code(502).send({
        code: 'oap_write_failed',
        message: errMsg(err),
      });
    }
  });

  /* POST /api/admin/templates/validate — the checks a save runs, without
   * saving: `{ name, content }` → `{ problems }`. Import calls it before it
   * stages a file, so a file that could not be published is refused when it
   * is opened rather than at the end of an editing session. An overlay name is
   * checked against the source row it would merge into, as save-translation
   * checks it. Gated like the save it stands in for. */
  app.post<{ Body: { name?: string; content?: unknown } }>(
    '/api/admin/templates/validate',
    { preHandler: auth },
    async (req, reply) => {
      const { name, content } = req.body ?? {};
      if (typeof name !== 'string' || content === undefined) {
        return reply.code(400).send({
          code: 'invalid_validate_body',
          message: 'body must be { name: string, content: object }',
        });
      }
      const parsed = parseName(name);
      if (!parsed) {
        return reply.code(400).send({
          code: 'invalid_template_name',
          message: `expected horizon.<kind>.<key>[.i18n.<locale>], got ${JSON.stringify(name)}`,
        });
      }
      if (denyRow(req, reply, parsed, 'write')) return;
      const kind = parsed.kind as TemplateKind;
      if (parsed.locale === undefined) {
        const problems = publishProblems(kind, parsed.key, content, deps.config.current.security.trustedLinkDomains);
        return reply.send({ problems });
      }
      const status = await loadStatus(deps);
      const sourceName = formatName(kind, parsed.key);
      const sourceRow = status.rows.find((r) => r.name === sourceName && r.locale === undefined);
      const sourceCfg = sourceRow?.remote?.configuration ?? sourceRow?.bundled?.configuration ?? null;
      const sourceEnv = sourceCfg ? parseEnvelope(sourceCfg) : null;
      if (!sourceEnv) {
        return reply.code(409).send({
          code: 'source_template_unreadable',
          message: `no readable source template for ${sourceName}; an overlay cannot be validated without it`,
        });
      }
      const problems: TemplateProblem[] = overlayFindings(sourceEnv.content, content).map((f) => ({
        path: dottedPath(f.path),
        message: f.message,
      }));
      return reply.send({ problems });
    },
  );

  /* POST /api/admin/templates/disable — "delete" a template. OAP has no
   * hard DELETE, so deletion is a soft `disable` of the remote UI-template
   * (a disabled row is dropped from the bundle, so the template vanishes
   * from the UI). The record keeps its content, and
   * `/api/admin/templates/enable` turns it back on.
   *
   *   - remote present       → disable that row.
   *   - bundled, no remote    → create a remote from the bundled config
   *     first (so OAP has a row to flag), then disable it; otherwise a
   *     bundled-fallback has no id to disable and the bundle keeps serving.
   *     That create is NOT content-checked like the push routes are — the row
   *     it materialises is disabled in the same call, so nothing renders it.
   *   - neither               → nothing on OAP (a local-only browser draft
   *     is removed client-side); no-op.
   *
   * Local-only drafts never reach here — the SPA removes them from the
   * browser directly (a true hard delete; they were never on OAP). */
  app.post<{ Body: { name?: string } }>(
    '/api/admin/templates/disable',
    { preHandler: auth },
    async (req, reply) => {
      const { name } = req.body ?? {};
      if (typeof name !== 'string') {
        return reply.code(400).send({
          code: 'invalid_disable_body',
          message: 'body must be { name: string }',
        });
      }
      const parsedDisable = parseName(name);
      if (!parsedDisable) {
        return reply.code(400).send({
          code: 'invalid_template_name',
          message: `expected horizon.<overview|layer|alert>.<key>, got ${JSON.stringify(name)}`,
        });
      }
      if (denyRow(req, reply, parsedDisable, 'write')) return;
      resync(); // disable picks bundled-fallback vs remote based on status — must be fresh, or we create a duplicate
      const status = await loadStatus(deps);
      if (status.unreachable) {
        return reply.code(409).send({
          code: 'oap_unreachable',
          message: 'OAP admin port unreachable — templates are read-only',
        });
      }
      // A duplicated name resolves to the ONE row Horizon renders, so deleting
      // here would disable that row, report success, and leave the sibling
      // rendering — the template would look deleted and then come back. Horizon
      // never resolves a duplicate, so refuse and say which rows are in the way
      // rather than half-applying the delete.
      const conflict = status.conflicts.find((c) => c.name === name);
      if (conflict) {
        return reply.code(409).send({
          code: 'template_name_conflicted',
          message:
            `"${name}" is stored on ${conflict.enabledIds.length} enabled OAP rows ` +
            `(${conflict.enabledIds.join(', ')}). Deleting would disable only the copy Horizon renders ` +
            'and leave the other rendering. Retire the copies you do not want on OAP first, then delete here.',
          enabledIds: conflict.enabledIds,
        });
      }
      const row = status.rows.find((r) => r.name === name);
      if (!row?.remote && !row?.bundled) {
        // Nothing on OAP and no bundle — already gone.
        return reply.send(filterStatusToReadable(await loadStatus(deps), readableRow(req)));
      }
      try {
        if (row.remote) {
          await disableAndConfirm(deps.uiTemplateClient(), row.remote.id, logger);
        } else if (row.bundled) {
          // Bundled-fallback (no remote yet): materialise a remote from the
          // bundled config so there's a row to flag disabled.
          const id = await createAndConfirm(deps.uiTemplateClient(), row.bundled.configuration, logger);
          await disableAndConfirm(deps.uiTemplateClient(), id, logger);
        }
        resync();
        return reply.send(filterStatusToReadable(await loadStatus(deps), readableRow(req)));
      } catch (err) {
        if (err instanceof WriteNotVisibleError) {
          logger.warn({ name, id: err.id }, 'disable bundled-fallback create propagation timeout');
          return reply.code(504).send({
            code: 'oap_propagation_timeout',
            message: err.message,
            id: err.id,
          });
        }
        logger.warn({ err: errMsg(err), name }, 'disable on OAP failed');
        return reply.code(502).send({ code: 'oap_write_failed', message: errMsg(err) });
      }
    },
  );
  /* POST /api/admin/templates/enable — turn a disabled record back on, with
   * the content it holds. Whether that content is valid is a separate
   * question: an invalid record comes back invalid and is reported as such,
   * exactly as before it was disabled. Nothing is checked or rewritten. */
  app.post<{ Body: { name?: string } }>(
    '/api/admin/templates/enable',
    { preHandler: auth },
    async (req, reply) => {
      const { name } = req.body ?? {};
      if (typeof name !== 'string') {
        return reply.code(400).send({
          code: 'invalid_enable_body',
          message: 'body must be { name: string }',
        });
      }
      const parsed = parseName(name);
      if (!parsed) {
        return reply.code(400).send({
          code: 'invalid_template_name',
          message: `expected horizon.<overview|layer|alert>.<key>, got ${JSON.stringify(name)}`,
        });
      }
      if (denyRow(req, reply, parsed, 'write')) return;
      resync();
      const status = await loadStatus(deps);
      if (status.unreachable) {
        return reply.code(409).send({
          code: 'oap_unreachable',
          message: 'OAP admin port unreachable — templates are read-only',
        });
      }
      // A name resolves to an enabled record whenever it has one, so a row
      // that is not disabled has nothing to turn on.
      const row = status.rows.find((r) => r.name === name);
      if (!row?.remote?.disabled) {
        return reply.send(filterStatusToReadable(status, readableRow(req)));
      }
      try {
        await updateEnabledAndConfirm(deps.uiTemplateClient(), row.remote.id, row.remote.configuration, logger);
        resync();
        return reply.send(filterStatusToReadable(await loadStatus(deps), readableRow(req)));
      } catch (err) {
        if (err instanceof WriteNotVisibleError) {
          logger.warn({ name, id: err.id }, 'enable propagation timeout');
          return reply.code(504).send({
            code: 'oap_propagation_timeout',
            message: err.message,
            id: err.id,
          });
        }
        logger.warn({ err: errMsg(err), name }, 'enable on OAP failed');
        return reply.code(502).send({ code: 'oap_write_failed', message: errMsg(err) });
      }
    },
  );
}

/**
 * An enabled invalid template is checked or disabled — never written over. A
 * write would replace the record an operator has not yet looked at, and a
 * stale page that still offers the write must not be able to. Answers 409 and
 * returns true when `name` is held by an invalid row.
 */
function refuseOverInvalid(status: SyncStatus, name: string, reply: FastifyReply): boolean {
  const row = status.rows.find((r) => r.name === name);
  if (row?.status !== 'invalid') return false;
  void reply.code(409).send({
    code: 'template_invalid',
    message: `"${name}" is stored on OAP as an invalid template. Check its problems or disable it before configuring a new one.`,
  });
  return true;
}

/**
 * Content on its way to OAP under the row key it will be stored as. Returns the
 * issue list in the `<path>: <message>` shape every publish route answers 400
 * `invalid_content` with, or `null` when the content is publishable.
 *
 * Checked HERE and nowhere earlier: this is the last step before a template
 * becomes everyone's, while the editor's browser-local draft is expected to be
 * half-authored (a new widget starts with no MQE at all). Two parts:
 *
 *   1. {@link templateIdentityIssue} — the row must be readable, and readable AS
 *      what it holds. Answered ALONE: when the identity is wrong the rest of the
 *      payload belongs to some other template, so listing its field defects
 *      would point at the wrong repair.
 *   2. The kind's structural bar — {@link layerTemplatePushSchema} (plus
 *      {@link layerCrossRefIssues}, the rules that span two parts of one file),
 *      {@link overviewTemplatePushSchema}, the 3D-map validator, or for an
 *      alarm page the default page's or a named page's schema, by key. Each
 *      rejects MALFORMED content, never merely incomplete content.
 */
function publishProblems(
  kind: TemplateKind,
  key: string,
  content: unknown,
  trustedLinkDomains: readonly string[],
): TemplateProblem[] {
  const identity = templateIdentityIssue(kind, key, content);
  if (identity) {
    return [
      identity.path === 'name'
        ? { path: ['name'], record: true, message: identity.message }
        : { path: [identity.path], message: identity.message },
    ];
  }
  if (kind === 'layer') {
    const v = layerTemplatePushSchema.safeParse(content);
    if (!v.success) return zodProblems(v.error);
    const problems: TemplateProblem[] = layerCrossRefIssues(v.data, { complete: false }).map((i) => ({
      path: dottedPath(i.path),
      message: i.message,
    }));
    problems.push(...malformedRecordTraces(content, v.data));
    // The domain half of the link policy needs config, so it cannot live in
    // the schema. Applying it HERE too means a publish is refused with the
    // reason instead of succeeding and then vanishing on the read path.
    const link = v.data.documentLink;
    if (link) {
      const linkIssue = linkDomainIssue(link, trustedLinkDomains);
      if (linkIssue) problems.push({ path: ['documentLink'], message: linkIssue });
    }
    return problems;
  }
  if (kind === 'overview') {
    const v = overviewTemplatePushSchema.safeParse(content);
    return v.success ? [] : zodProblems(v.error);
  }
  if (kind === 'infra-3d') {
    return infra3dConfigIssues(content).map((i) => ({ path: issuePath(i), message: i.message }));
  }
  if (kind === 'alert') {
    const v = alertTemplateSchemaFor(key).safeParse(content);
    return v.success ? [] : zodProblems(v.error);
  }
  const singleton = SINGLETON_SCHEMAS[kind];
  if (singleton) {
    const v = singleton.safeParse(content);
    return v.success ? [] : zodProblems(v.error);
  }
  return [];
}

/**
 * The widget schema reads a bad `recordTrace` as absent, so a stored one only
 * leads to the notice that asks which source to query. Publishing it would
 * store a choice that never takes effect, so compare each raw widget with its
 * parsed one.
 */
function malformedRecordTraces(raw: unknown, parsed: unknown): TemplateProblem[] {
  const parsedByPath = new Map(widgetEntries(parsed).map((e) => [e.path, e.w]));
  return widgetEntries(raw)
    .filter(({ path, w }) => w.recordTrace !== undefined && parsedByPath.get(path)?.recordTrace === undefined)
    .map(({ path }) => ({
      path: dottedPath(`${path}.recordTrace`),
      message: `malformed \`recordTrace\` — expected { "source": "<trace store>" }, with ${TRACE_STORES.join(', ')}`,
    }));
}

/** {@link publishProblems} in the `<path>: <message>` form every publish route
 *  answers 400 `invalid_content` with, or `null` when the content publishes. */
function publishIssues(
  kind: TemplateKind,
  key: string,
  content: unknown,
  trustedLinkDomains: readonly string[],
): string[] | null {
  const problems = publishProblems(kind, key, content, trustedLinkDomains);
  return problems.length > 0 ? problems.map(formatProblem) : null;
}

/** Every kind not handled above. Typed as a TOTAL record minus the ones with
 *  their own branch, so adding a `TemplateKind` fails to compile until its
 *  validator is supplied — an unvalidated kind means storing arbitrary JSON
 *  that `GET /api/configs/settings` then serves to every signed-in user, and
 *  that must not be reachable by simply forgetting. */
const SINGLETON_SCHEMAS: Record<Exclude<TemplateKind, 'layer' | 'overview' | 'infra-3d' | 'alert'>, ZodType> =
  {
    theme: themeTemplateSchema,
    'time-defaults': timeDefaultsTemplateSchema,
  };

function zodProblems(err: ZodError): TemplateProblem[] {
  return err.issues.map((i) => ({ path: issuePath(i), message: i.message }));
}

function formatProblem(p: TemplateProblem): string {
  return `${p.path.join('.') || '(root)'}: ${p.message}`;
}

function dottedPath(dotted: string): Array<string | number> {
  if (!dotted) return [];
  return dotted.split('.').map((seg) => (/^\d+$/.test(seg) ? Number(seg) : seg));
}

/** Same check for a bundled row on its way out (reset-to-bundled / sync-all):
 *  the shipped bundle is validated in CI, but the container's
 *  `bundled_templates/` directory is documented as replaceable, so what a push
 *  actually reads off disk still has to hold up. */
function bundledPushIssues(
  row: SyncStatus['rows'][number],
  trustedLinkDomains: readonly string[],
): string[] | null {
  if (!row.bundled) return null;
  const env = parseEnvelope(row.bundled.configuration);
  return env ? publishIssues(row.kind, row.key, env.content, trustedLinkDomains) : null;
}

/**
 * A SyncStatus carrying only the rows the caller may read. Every list in the
 * envelope is narrowed, not just `rows` — a conflict or unreadable entry names
 * a template and its kind, which is the same disclosure by another route.
 *
 * `mode` / `unreachable` stay: they describe the store, not any row, and the
 * banner is what tells an operator why their page is read-only.
 */
function filterStatusToReadable(
  status: SyncStatus,
  readable: (r: { kind: TemplateKind; locale?: string }) => boolean,
): SyncStatus {
  return {
    ...status,
    rows: status.rows.filter(readable),
    conflicts: status.conflicts.filter((c) => readable(c)),
    unreadable: status.unreadable.filter((u) => readable(u)),
  };
}

async function loadStatus(deps: TemplateSyncAdminDeps): Promise<SyncStatus> {
  return getSyncStatus({
    client: deps.uiTemplateClient(),
    bundled: () => iterateBundledTemplates(),
    logger,
  });
}

function errMsg(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
