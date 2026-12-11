"use client";

import { useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { LAMPORTS_PER_SOL, SystemProgram, Transaction } from "@solana/web3.js";
import {
  AnimatePresence,
  motion,
  Reorder,
  useDragControls,
} from "framer-motion";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { ChevronDown, ChevronUp, GripVertical, Lock, PenLine, Plus, X } from "lucide-react";
import BN from "bn.js";
import { permissionPdaFromAccount } from "@magicblock-labs/ephemeral-rollups-sdk";
import { getProgram, ParticipantAccount, RoundAccount } from "@/lib/program";
import { participantPda, preferencesPda } from "@/lib/pdas";
import { teeConnection } from "@/lib/tee";
import { springLayout, springSnappy } from "@/lib/motion";
import { useT } from "@/lib/i18n";
import { classifyError } from "@/lib/errors";
import {
  createSessionIx,
  sessionExpiry,
  sessionKey,
  sessionTokenPda,
  SESSION_FUNDING_SOL,
} from "@/lib/session";
import { Button, ErrorText, Label, Note, Panel } from "./ui";
import { useToast } from "./Toast";

/**
 * One chosen person, with three ways to move them.
 *
 * Dragging was the only way to reorder, which made this list unusable with a
 * keyboard and awkward on a phone, where the row is also a scroll surface. The
 * arrows are the real control — 44px, focusable, and unambiguous — and the
 * grip stays as the faster gesture for a pointer.
 *
 * Every label comes from the dictionary. They used to be Spanish literals, so
 * a screen reader in English mode read half the interface in the wrong
 * language, which the dictionary parity test cannot see.
 */
function ChosenRow({
  p,
  pos,
  total,
  onRemove,
  onMove,
}: {
  p: ParticipantAccount;
  pos: number;
  total: number;
  onRemove: () => void;
  onMove: (delta: -1 | 1) => void;
}) {
  const controls = useDragControls();
  const reduce = usePrefersReducedMotion();
  const t = useT();

  return (
    <Reorder.Item
      value={p}
      dragListener={false}
      dragControls={controls}
      whileDrag={reduce ? undefined : { scale: 1.03, zIndex: 5 }}
      transition={springLayout}
      className="glass glass-sealed flex touch-pan-y items-center gap-2 rounded-xl px-2 py-2 sm:gap-3 sm:px-3"
    >
      {/* Pointer-only affordance: hidden from touch, where the arrows serve. */}
      <button
        onPointerDown={(e) => controls.start(e)}
        aria-label={t.ranking.reorder}
        tabIndex={-1}
        className="hidden h-11 w-6 shrink-0 cursor-grab touch-none items-center justify-center text-muted active:cursor-grabbing sm:flex"
      >
        <GripVertical className="h-4 w-4" aria-hidden />
      </button>

      <motion.span
        layout
        transition={springSnappy}
        aria-label={`${t.ranking.position} ${pos}`}
        className="tnum flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-sealed font-mono text-2xs text-onSealed"
      >
        {pos}
      </motion.span>

      <span className="min-w-0 flex-1 truncate font-mono text-sm">{p.handle}</span>

      <div className="flex shrink-0 items-center">
        <button
          onClick={() => onMove(-1)}
          disabled={pos === 1}
          aria-label={`${t.ranking.moveUp}: ${p.handle}`}
          className="flex h-11 w-11 cursor-pointer items-center justify-center rounded-lg text-muted transition-colors hover:text-chalk disabled:cursor-not-allowed disabled:opacity-25"
        >
          <ChevronUp className="h-4 w-4" aria-hidden />
        </button>
        <button
          onClick={() => onMove(1)}
          disabled={pos === total}
          aria-label={`${t.ranking.moveDown}: ${p.handle}`}
          className="flex h-11 w-11 cursor-pointer items-center justify-center rounded-lg text-muted transition-colors hover:text-chalk disabled:cursor-not-allowed disabled:opacity-25"
        >
          <ChevronDown className="h-4 w-4" aria-hidden />
        </button>
        <motion.button
          onClick={onRemove}
          aria-label={`${t.ranking.remove}: ${p.handle}`}
          whileTap={reduce ? undefined : { scale: 0.9 }}
          className="flex h-11 w-11 cursor-pointer items-center justify-center rounded-lg text-muted transition-colors hover:text-open"
        >
          <X className="h-3.5 w-3.5" aria-hidden />
        </motion.button>
      </div>
    </Reorder.Item>
  );
}

export function RankingBuilder({
  round,
  me,
  participants,
  onSubmitted,
}: {
  round: RoundAccount;
  me: ParticipantAccount;
  participants: ParticipantAccount[];
  onSubmitted: () => void;
}) {
  const wallet = useWallet();
  const { connection } = useConnection();
  const t = useT();
  const toast = useToast();
  const reduce = usePrefersReducedMotion();

  const others = participants
    .filter((p) => p.side !== me.side)
    .sort((a, b) => a.index - b.index);

  const [chosen, setChosen] = useState<ParticipantAccount[]>([]);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const chosenKeys = new Set(chosen.map((c) => c.address.toBase58()));
  const available = others.filter((p) => !chosenKeys.has(p.address.toBase58()));

  async function submit() {
    if (!wallet.publicKey || !wallet.signMessage) return;
    setBusy(true);
    setError(null);
    try {
      const owner = wallet.publicKey;
      const session = sessionKey(owner);
      const token = sessionTokenPda(session.publicKey, owner);

      // Authorise the session key, if it is not already authorised.
      //
      // This is an ordinary L1 transaction to a program that exists on L1,
      // which is exactly what a wallet can simulate — so it is the one
      // signature this flow still costs, and the one that will not be refused.
      // The transfer rides along because the session key pays the rollup fee
      // afterwards and starts with nothing.
      const authorise = async () => {
        const tx = new Transaction()
          .add(createSessionIx(owner, session.publicKey, sessionExpiry()))
          .add(
            SystemProgram.transfer({
              fromPubkey: owner,
              toPubkey: session.publicKey,
              lamports: Math.round(SESSION_FUNDING_SOL * LAMPORTS_PER_SOL),
            }),
          );
        tx.feePayer = owner;
        tx.recentBlockhash = (
          await connection.getLatestBlockhash("confirmed")
        ).blockhash;
        // The session key has to sign for its own token to be created.
        await session.signTransaction(tx);
        const sig = await wallet.sendTransaction(tx, connection, {
          signers: [session.keypair],
        });
        await connection.confirmTransaction(sig, "confirmed");
        toast(t.ranking.sessionCreated);
      };

      if (!(await connection.getAccountInfo(token))) await authorise();

      // The enclave still learns who you are from YOUR signature — this one is
      // over a message, not a transaction, so there is nothing for a wallet to
      // simulate and nothing for it to refuse. What the session key signs is
      // the transaction, which is the part a wallet cannot make sense of once
      // the round lives on the rollup.
      const conn = await teeConnection(owner, (m) => wallet.signMessage!(m));
      const program = getProgram(conn, session as any);
      const preferences = preferencesPda(round.address, owner);

      const send = () =>
        program.methods
          .submitRanking(
            new BN(round.roundId.toString()),
            Buffer.from(chosen.map((c) => c.index)),
          )
          .accountsPartial({
            signer: session.publicKey,
            wallet: owner,
            sessionToken: token,
            round: round.address,
            participant: participantPda(round.address, owner),
            preferences,
            preferencesPermission: permissionPdaFromAccount(preferences),
          })
          .rpc();

      try {
        await send();
      } catch (e) {
        // A session token that exists is not necessarily a session token that
        // works: they expire, and the account outlives the authority it
        // carried. Checking that from here would mean parsing an account laid
        // out by somebody else's program, so the program's own refusal is the
        // check — it names InvalidSession, and the answer to it is a fresh
        // session rather than an error the person can do nothing about.
        if (classifyError(e) !== "badSession") throw e;
        await authorise();
        await send();
      }

      setDone(true);
      toast(t.ranking.sealed);
      onSubmitted();
    } catch (e: any) {
      const msg = t.errors[classifyError(e)];
      setError(msg);
      toast(msg, "error");
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      // Someone who just sealed a list has to see that it worked.
      <motion.div
        initial={reduce ? undefined : { y: 10 }}
        animate={reduce ? undefined : { y: 0 }}
        transition={springLayout}
      >
        <Panel sealed className="space-y-5 p-6">
          <div className="flex items-center gap-2.5">
            <motion.span
              initial={reduce ? undefined : { scale: 0.5 }}
              animate={reduce ? undefined : { scale: 1 }}
              transition={{ type: "spring", stiffness: 380, damping: 18 }}
              className="glass glass-sealed flex h-9 w-9 items-center justify-center rounded-xl text-sealed"
            >
              <Lock className="h-4 w-4" aria-hidden />
            </motion.span>
            <Label>{t.ranking.sealed}</Label>
          </div>
          <Note>{t.ranking.sealedNote}</Note>
          <Button variant="ghost" onClick={() => setDone(false)}>
            <PenLine className="h-3.5 w-3.5" aria-hidden />
            {t.ranking.change}
          </Button>
        </Panel>
      </motion.div>
    );
  }

  return (
    <Panel sealed className="space-y-6 p-5 sm:p-6">
      <div className="space-y-2">
        <Label>{t.ranking.label}</Label>
        <Note>{t.ranking.help}</Note>
      </div>

      {chosen.length > 0 && (
        <div className="space-y-2.5">
          <p className="font-mono text-2xs uppercase tracking-[0.16em] text-muted">
            {t.ranking.dragHint}
          </p>
          <Reorder.Group
            axis="y"
            values={chosen}
            onReorder={setChosen}
            className="space-y-2"
          >
            {chosen.map((p, i) => (
              <ChosenRow
                key={p.address.toBase58()}
                p={p}
                pos={i + 1}
                total={chosen.length}
                onMove={(delta) =>
                  setChosen((c) => {
                    const to = i + delta;
                    if (to < 0 || to >= c.length) return c;
                    const next = [...c];
                    [next[i], next[to]] = [next[to], next[i]];
                    return next;
                  })
                }
                onRemove={() =>
                  setChosen((c) => c.filter((x) => !x.address.equals(p.address)))
                }
              />
            ))}
          </Reorder.Group>
        </div>
      )}

      {available.length > 0 && (
        <div className="space-y-2.5">
          <p className="font-mono text-2xs uppercase tracking-[0.16em] text-muted">
            {t.ranking.tapToAdd}
          </p>
          <div className="flex flex-wrap gap-2">
            <AnimatePresence initial={false}>
              {available.map((p) => (
                <motion.button
                  key={p.address.toBase58()}
                  layout
                  // These are the control: you cannot build a ranking
                  // without them. A stalled entrance leaves a panel that asks
                  // you to tap people and shows none.
                  initial={reduce ? undefined : { scale: 0.9 }}
                  animate={reduce ? undefined : { scale: 1 }}
                  exit={reduce ? undefined : { scale: 0.9 }}
                  whileTap={reduce ? undefined : { scale: 0.94 }}
                  transition={springSnappy}
                  onClick={() => setChosen((c) => [...c, p])}
                  className="glass flex h-11 cursor-pointer items-center gap-2 rounded-xl px-3.5 font-mono text-sm text-chalk"
                >
                  <Plus className="h-3.5 w-3.5 text-sealed" aria-hidden />
                  {p.handle}
                </motion.button>
              ))}
            </AnimatePresence>
          </div>
        </div>
      )}

      {others.length === 0 && <Note>{t.ranking.nobody}</Note>}

      {error && <ErrorText>{error}</ErrorText>}

      <div className="space-y-3">
        <Button
          variant="sealed"
          onClick={submit}
          busy={busy}
          disabled={chosen.length === 0}
          full
        >
          <Lock className="h-3.5 w-3.5" aria-hidden />
          {t.ranking.seal}
        </Button>
        <Note>{t.ranking.signatureNote}</Note>
      </div>
    </Panel>
  );
}
