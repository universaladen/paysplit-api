/**
 * Statements and receipts, generated from the ledger so totals always reconcile:
 * for every account, opening + credits + debits = closing.
 */
import type { User } from '@prisma/client';
import PDFDocument from 'pdfkit';
import type { Db } from '../db.js';
import { formatNaira } from '../lib/money.js';

export interface StatementLine {
  date: string;
  reference: string;
  description: string;
  account: string;
  creditKobo: bigint;
  debitKobo: bigint;
  balanceKobo: bigint;
}

export interface Statement {
  user: { name: string; email: string };
  from: string;
  to: string;
  currency: 'NGN';
  accounts: { name: string; openingKobo: bigint; creditsKobo: bigint; debitsKobo: bigint; closingKobo: bigint }[];
  lines: StatementLine[];
  totals: { openingKobo: bigint; creditsKobo: bigint; debitsKobo: bigint; closingKobo: bigint };
  reconciled: boolean;
  generatedAt: string;
}

export async function buildStatement(db: Db, user: User, from: Date, to: Date): Promise<Statement> {
  const accounts = await db.ledgerAccount.findMany({ where: { userId: user.id }, include: { wallet: true } });
  const nameOf = (a: (typeof accounts)[number]) => (a.type === 'USER_SALARY' ? 'Salary account' : `Wallet: ${a.wallet?.name ?? a.name}`);
  const out: Statement['accounts'] = [];
  const lines: StatementLine[] = [];
  let reconciled = true;

  for (const a of accounts) {
    const opening = (await db.ledgerPosting.aggregate({ where: { accountId: a.id, createdAt: { lt: from } }, _sum: { amountKobo: true } }))._sum.amountKobo ?? 0n;
    const postings = await db.ledgerPosting.findMany({
      where: { accountId: a.id, createdAt: { gte: from, lte: to } },
      include: { journalEntry: true },
      orderBy: { createdAt: 'asc' },
    });
    let running = opening;
    let credits = 0n;
    let debits = 0n;
    for (const p of postings) {
      running += p.amountKobo;
      if (p.amountKobo > 0n) credits += p.amountKobo;
      else debits += p.amountKobo;
      lines.push({
        date: p.createdAt.toISOString(),
        reference: p.journalEntry.reference,
        description: p.journalEntry.description,
        account: nameOf(a),
        creditKobo: p.amountKobo > 0n ? p.amountKobo : 0n,
        debitKobo: p.amountKobo < 0n ? -p.amountKobo : 0n,
        balanceKobo: running,
      });
    }
    const closing = (await db.ledgerPosting.aggregate({ where: { accountId: a.id, createdAt: { lte: to } }, _sum: { amountKobo: true } }))._sum.amountKobo ?? 0n;
    if (opening + credits + debits !== closing) reconciled = false;
    out.push({ name: nameOf(a), openingKobo: opening, creditsKobo: credits, debitsKobo: -debits, closingKobo: closing });
  }
  lines.sort((a, b) => a.date.localeCompare(b.date));
  const sum = (f: (x: Statement['accounts'][number]) => bigint) => out.reduce((s, x) => s + f(x), 0n);
  return {
    user: { name: `${user.firstName} ${user.lastName}`, email: user.email },
    from: from.toISOString(),
    to: to.toISOString(),
    currency: 'NGN',
    accounts: out,
    lines,
    totals: { openingKobo: sum((x) => x.openingKobo), creditsKobo: sum((x) => x.creditsKobo), debitsKobo: sum((x) => x.debitsKobo), closingKobo: sum((x) => x.closingKobo) },
    reconciled,
    generatedAt: new Date().toISOString(),
  };
}

const csvCell = (v: string) => {
  const s = /^[=+\-@]/.test(v) ? `'${v}` : v; // neutralise spreadsheet formula injection
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const naira = (k: bigint) => (Number(k) / 100).toFixed(2);

export function statementCsv(st: Statement): string {
  const rows = [['date', 'reference', 'account', 'description', 'credit_ngn', 'debit_ngn', 'balance_ngn']];
  for (const l of st.lines) rows.push([l.date, l.reference, l.account, l.description, naira(l.creditKobo), naira(l.debitKobo), naira(l.balanceKobo)]);
  rows.push([]);
  rows.push(['account', 'opening_ngn', 'credits_ngn', 'debits_ngn', 'closing_ngn']);
  for (const a of st.accounts) rows.push([a.name, naira(a.openingKobo), naira(a.creditsKobo), naira(a.debitsKobo), naira(a.closingKobo)]);
  rows.push(['TOTAL', naira(st.totals.openingKobo), naira(st.totals.creditsKobo), naira(st.totals.debitsKobo), naira(st.totals.closingKobo)]);
  return rows.map((r) => r.map((c) => csvCell(String(c))).join(',')).join('\n') + '\n';
}

function toBuffer(build: (doc: PDFKit.PDFDocument) => void): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40 });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    build(doc);
    doc.end();
  });
}

export function statementPdf(st: Statement): Promise<Buffer> {
  return toBuffer((doc) => {
    doc.fontSize(18).text('PaySplit account statement');
    doc.moveDown(0.3).fontSize(10).fillColor('#555').text(`${st.user.name} (${st.user.email})`);
    doc.text(`Period: ${st.from.slice(0, 10)} to ${st.to.slice(0, 10)}   Generated: ${st.generatedAt}`);
    doc.fillColor('#000').moveDown();
    doc.fontSize(12).text('Summary');
    doc.fontSize(9);
    for (const a of st.accounts) doc.text(`${a.name}: opening ${formatNaira(a.openingKobo)} | credits ${formatNaira(a.creditsKobo)} | debits ${formatNaira(a.debitsKobo)} | closing ${formatNaira(a.closingKobo)}`);
    doc.text(`Total closing balance: ${formatNaira(st.totals.closingKobo)}   Reconciled: ${st.reconciled ? 'yes' : 'NO'}`);
    doc.moveDown().fontSize(12).text('Entries');
    doc.fontSize(8);
    for (const l of st.lines) {
      const amt = l.creditKobo > 0n ? `+${formatNaira(l.creditKobo)}` : `-${formatNaira(l.debitKobo)}`;
      doc.text(`${l.date.slice(0, 16).replace('T', ' ')}  ${l.reference}  ${l.account}  ${l.description}  ${amt}  bal ${formatNaira(l.balanceKobo)}`);
    }
  });
}

export function receiptPdf(
  r: { reference: string; type: string; amountKobo: number; feeKobo: number; date: string; source: string; destination: string; status: string; providerReference: string | null },
  user: User,
): Promise<Buffer> {
  return toBuffer((doc) => {
    doc.fontSize(18).text('PaySplit receipt');
    doc.moveDown().fontSize(11);
    const rows: [string, string][] = [
      ['Reference', r.reference],
      ['Type', r.type.replace(/_/g, ' ')],
      ['Amount', formatNaira(BigInt(r.amountKobo))],
      ['Fee', formatNaira(BigInt(r.feeKobo))],
      ['Date', r.date],
      ['From', r.source],
      ['To', r.destination],
      ['Status', r.status],
      ['Provider reference', r.providerReference ?? '-'],
      ['Account holder', `${user.firstName} ${user.lastName}`],
    ];
    for (const [k, v] of rows) doc.text(`${k}: ${v}`);
  });
}
