import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as outcome from "../src/lib/bot-reply-outcome.ts";

type Inbound = {
    id: string;
    createdAt: Date;
    botProcessedAt: Date | null;
    botInputText: string;
    botAttribution: null;
};

test("failed delivery, duplicate jobs and recovery do not regenerate a reply", async () => {
    const source = readFileSync(new URL("../src/app/actions/chat.ts", import.meta.url), "utf8");
    const start = source.indexOf("export async function processQueuedInboundBatch(");
    const end = source.indexOf("export async function getConversations(", start);
    const expiry = source.match(/^const BOT_PENDING_MAX_AGE_MS = .+;$/m)?.[0];
    assert.ok(start >= 0 && end > start && expiry);
    const code = ts.transpileModule(expiry + "\n" + source.slice(start, end), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;

    const inbound = (id: string, ageMs = 0): Inbound => ({
        id, createdAt: new Date(Date.now() - ageMs),
        botProcessedAt: null, botInputText: "Mensaje de prueba", botAttribution: null,
    });
    const messages = [inbound("old", 86_400_000), inbound("first")];
    const generated: string[] = [];
    let queued = 0;
    const model = {
        async findMany({ where }) {
            return messages.filter((message) => !message.botProcessedAt &&
                (!where.createdAt?.gte || message.createdAt >= where.createdAt.gte));
        },
        async findFirst() {
            return messages.find((message) => !message.botProcessedAt);
        },
        async updateMany({ where, data }) {
            const selected = messages.filter((message) => !message.botProcessedAt &&
                (typeof where.id === "string" ? message.id === where.id : !where.id || where.id.in.includes(message.id)) &&
                (!where.createdAt?.lt || message.createdAt < where.createdAt.lt));
            for (const message of selected) message.botProcessedAt = data.botProcessedAt;
            return { count: selected.length };
        },
    };
    const exports: Record<string, (...args: string[]) => Promise<unknown>> = {};
    vm.runInNewContext(code, {
        exports,
        require: () => ({ enqueueBotReplyBatch: async () => { queued++; } }),
        prisma: {
            message: model,
            conversation: { findUnique: async () => ({ botActive: true }) },
            $transaction: (run) => run({ message: model }),
        },
        getSystemSettingsOrDefaults: async () => ({ isBotEnabled: true, messageBatchingEnabled: true }),
        shouldSkipAutoReplyText: () => false,
        getLatestSentCustomerBotText: async () => null,
        async maybeSendAutomatedReply(_conversationId: string, messageId: string) {
            generated.push(messageId);
            throw new Error("Simulated gateway failure");
        },
        console: { info() {}, warn() {} },
        ...outcome,
    });
    const { processQueuedInboundBatch: process, recoverPendingInboundBatches: recover } = exports;
    await Promise.all([process("conversation", "job-1"), process("conversation", "job-2")]);
    assert.equal(await recover(), 0);
    for (let index = 0; index < 8; index++) await process("conversation", "retry");
    assert.deepEqual(generated, ["first"]);
    assert.equal(queued, 0);
    assert.ok(messages[0].botProcessedAt);

    messages.push(inbound("new-customer-message"));
    await process("conversation", "new-job");
    assert.deepEqual(generated, ["first", "new-customer-message"]);
});
