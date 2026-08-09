/**
 * Cert-login routes.
 *
 *   POST /auth/cert                 — multipart upload (p12 + passphrase). Single
 *                                    streaming response (text/event-stream) that
 *                                    emits one frame per graph node. Final frame
 *                                    is a "result" event; on success the route
 *                                    has already updated req.session.user.
 *   GET  /auth/cert/status          — returns { authenticated: bool } for the UI.
 *   POST /auth/cert/logout          — clears the session.
 *
 * The user's passphrase lives only in memory for the duration of the request —
 * Multer's memoryStorage holds the uploaded buffer, the graph processes it,
 * then we drop references and let GC collect. The passphrase is never stored.
 *
 * The PKCS#12 itself is re-exported under a server-known passphrase and kept
 * in the process-local session cert store for as long as the user is signed
 * in; it is never written to Mongo or disk. Logging out drops it immediately.
 * See src/core/cert-login/session-cert-store.ts.
 */

import { Router, type Express, type Request, type Response } from 'express';
import multer from 'multer';
import { runCertLoginStream, type LoginEvent } from '../core/cert-login/graph.js';
import { runPassphraseHint } from '../core/cert-login/passphrase-hint-graph.js';
import { dropSessionCert } from '../core/cert-login/session-cert-store.js';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize:  256 * 1024,        // 256 KiB — typical FNMT P12 is < 8 KiB; idCAT < 12 KiB
    fieldSize: 4   * 1024,
    files:     1,
    fields:    4,
  },
});

export function attachCertLoginRoutes(app: Express): void {
  const router = Router();

  // ---------------------------------------------------------------------------
  // Status — used by the UI to redirect already-authenticated users.
  // ---------------------------------------------------------------------------
  router.get('/cert/status', (req: Request, res: Response) => {
    res.json({
      authenticated: !!req.session?.user,
      nif:           req.session?.user?.nif ?? null,
      fullName:      req.session?.user?.name ?? null,
    });
  });

  // ---------------------------------------------------------------------------
  // Passphrase hint — extract NIF from filename (FNMT/idCAT export pattern).
  // UI calls this on file-drop to pre-populate the passphrase input. Runs
  // through the LangGraph in src/core/cert-login/passphrase-hint-graph.ts.
  // ---------------------------------------------------------------------------
  router.post('/cert/passphrase-hint', async (req: Request, res: Response) => {
    const filename = typeof req.body?.filename === 'string' ? req.body.filename : '';
    try {
      const result = await runPassphraseHint(filename);
      res.json(result);
    } catch (err: any) {
      // Fail open — the user can still type a passphrase manually.
      res.json({ nif: null, source: 'none', error: String(err?.message ?? err) });
    }
  });

  // ---------------------------------------------------------------------------
  // Login — streaming response, session set as the graph completes.
  // ---------------------------------------------------------------------------
  router.post('/cert', upload.single('p12'), async (req: Request, res: Response) => {
    const file = (req as any).file as Express.Multer.File | undefined;
    const passphrase = String(req.body?.passphrase ?? '');

    // Stamp the session with a non-empty placeholder BEFORE we set any
    // response header. With saveUninitialized:false an empty session
    // never produces a Set-Cookie, so without this the SSE response
    // streams out cookieless, the client redirects to /dashboard.html
    // sans cookie, and requireAuth bounces them back to /. Storing
    // certLoginAt forces the session middleware to call store.set()
    // and emit Set-Cookie with the response headers.
    (req.session as any).certLoginAt = new Date().toISOString();
    await new Promise<void>((resolve, reject) =>
      req.session.save((err) => (err ? reject(err) : resolve())),
    );

    res.setHeader('Content-Type',  'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection',    'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');         // disable nginx proxy buffering
    res.flushHeaders?.();

    function emit(kind: 'event' | 'result' | 'fatal', payload: unknown): void {
      // SSE frame
      res.write(`event: ${kind}\n`);
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    }

    if (!file || file.buffer.length === 0) {
      emit('fatal', { reason: 'no-file', message: 'No certificate file uploaded' });
      res.end();
      return;
    }

    try {
      for await (const step of runCertLoginStream({
        p12Buffer:  file.buffer,
        passphrase,
      })) {
        if (step.type === 'event') {
          emit('event', step.event);
        } else {
          // result step: set session on success, then emit and close.
          if (step.result.ok && step.result.sessionUser) {
            // The PersonSession shape in core/types.ts has tenantId/personId/name/email/picture.
            // We extend it with nif + certSerial via the augmented interface declared
            // in core/middleware.ts (cert-aware session). Cast is required because
            // express-session's typing module is augmented at compile time.
            (req.session as any).user = step.result.sessionUser;
            await new Promise<void>((resolve, reject) =>
              req.session.save((err) => (err ? reject(err) : resolve())),
            );
          }
          emit('result', step.result);
        }
      }
    } catch (err: any) {
      emit('fatal', { reason: 'internal-error', message: String(err?.message ?? err) });
    } finally {
      res.end();
    }
  });

  // ---------------------------------------------------------------------------
  // Logout
  // ---------------------------------------------------------------------------
  router.post('/cert/logout', (req: Request, res: Response) => {
    // Drop the warm PKCS#12 before the session goes, so the material does not
    // outlive the sign-in even by a process tick.
    const tenantId = (req.session as any)?.user?.tenantId;
    if (tenantId) dropSessionCert(tenantId);
    req.session.destroy((err) => {
      if (err) {
        res.status(500).json({ error: 'logout-failed' });
        return;
      }
      res.clearCookie('connect.sid');
      res.json({ ok: true });
    });
  });

  app.use('/auth', router);
}

// Re-export for routes-side consumers (e.g. tests).
export type { LoginEvent };
