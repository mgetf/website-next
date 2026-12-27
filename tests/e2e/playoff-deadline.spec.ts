import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { loginAs } from './helpers/auth';
import {
  E2E_USERS,
  resetDatabase,
  seedLeagueInfrastructure,
  seedUsers,
  seedReadyTeam,
  getTeamByName,
  type SeasonSeed,
} from './helpers/season';
import { PrismaClient } from '../../prisma/generated/client.js';
import { PrismaPg } from '@prisma/adapter-pg';

/**
 * Playoff play-by deadlines (rulebook 6.6.1): the match page shows how long a
 * bracket match has left, staff can move the deadline, and the staff board
 * lists open matches most urgent first.
 */
test.describe.configure({ mode: 'serial' });

const HOUR = 3600 * 1000;
const HOME = 'Deadline Home Team';
const AWAY = 'Deadline Away Team';

function createPrisma() {
  return new PrismaClient({
    adapter: new PrismaPg({
      connectionString:
        process.env.DATABASE_URL ?? 'postgresql://mgetf:mgetf@localhost:5433/mgetf_test',
    }),
  });
}

async function getPlayBy(matchId: number): Promise<Date | null> {
  const prisma = createPrisma();
  try {
    const match = await prisma.match.findUniqueOrThrow({
      where: { id: matchId },
      select: { playBy: true },
    });
    return match.playBy;
  } finally {
    await prisma.$disconnect();
  }
}

let league: SeasonSeed;
let matchId: number;
let firstPlayBy: Date;
let admin: { context: BrowserContext; page: Page };

test.afterAll(async () => {
  await admin?.context.close();
});

test.beforeAll(async ({ browser }) => {
  test.setTimeout(300_000);
  process.env.DATABASE_URL ??= 'postgresql://mgetf:mgetf@localhost:5433/mgetf_test';

  await resetDatabase();
  await seedUsers();
  league = await seedLeagueInfrastructure();
  for (const [name, acronym, captain, mate] of [
    [HOME, 'DHT', E2E_USERS.homeCaptain.steamId, E2E_USERS.homeTeammate.steamId],
    [AWAY, 'DAT', E2E_USERS.awayCaptain.steamId, E2E_USERS.awayTeammate.steamId],
  ] as const) {
    await seedReadyTeam({
      name,
      acronym,
      captainSteamId: captain,
      teammateSteamId: mate,
      regionId: league.regionId,
      divisionId: league.divisionId,
      seasonId: league.seasonId,
      joinPassword: 'join-pass-123',
    });
  }
  const homeId = (await getTeamByName(HOME)).id;
  const awayId = (await getTeamByName(AWAY)).id;

  // A bracket match created 3 days 18 hours ago: 30 hours left of its 5 days.
  const now = Date.now();
  firstPlayBy = new Date(now + 30 * HOUR);
  const prisma = createPrisma();
  try {
    const match = await prisma.match.create({
      data: {
        homeTeamId: homeId,
        awayTeamId: awayId,
        seasonId: league.seasonId,
        seasonNo: league.seasonNum,
        boSeries: 3,
        boGames: 1,
        createdAt: new Date(firstPlayBy.getTime() - 5 * 24 * HOUR),
        playBy: firstPlayBy,
        games: { create: [1, 2, 3].map((gameNum) => ({ gameNum })) },
      },
    });
    matchId = match.id;
    await prisma.playoffSlot.create({
      data: {
        seasonId: league.seasonId,
        divisionId: league.divisionId,
        format: 'SINGLE_ELIM',
        section: 'MAIN',
        round: 1,
        position: 1,
        team1Id: homeId,
        team2Id: awayId,
        matchId,
      },
    });
  } finally {
    await prisma.$disconnect();
  }

  admin = await loginAs(browser, {
    steamId: E2E_USERS.admin.steamId,
    username: E2E_USERS.admin.username,
    role: 'ADMIN',
    redirect: '/admin',
  });
});

test('anyone can see when a playoff match has to be played by', async ({ page }) => {
  await page.goto(`/matches/${matchId}`);
  const card = page.getByTestId('match-deadline');
  await expect(card).toBeVisible();
  await expect(card.getByText('Play by')).toBeVisible();
  await expect(card.getByText(/^1d \d+h left$/)).toBeVisible();
  await expect(card.getByText('5 days from when they are created', { exact: false })).toBeVisible();
  await expect(card.getByText('Match created', { exact: false })).toBeVisible();
});

test('staff can give a match more time, and it is logged on the match', async () => {
  const page = admin.page;
  await page.goto(`/matches/${matchId}`);
  await page.getByRole('button', { name: 'Deadline', exact: true }).click();
  await expect(page.getByText('Play-by Deadline')).toBeVisible();
  await page.getByLabel('Give 48 more hours').check();
  await page.locator('#adminDeadlineNote').fill('holiday scheduling');
  await Promise.all([
    page.waitForLoadState('networkidle'),
    page.getByRole('button', { name: 'Save Deadline' }).click(),
  ]);
  await expect(page.getByText('Deadline updated')).toBeVisible({ timeout: 20_000 });

  const playBy = await getPlayBy(matchId);
  expect(playBy?.getTime()).toBe(firstPlayBy.getTime() + 48 * HOUR);
  await expect(page.getByTestId('match-deadline').getByText(/^3d \d+h left$/)).toBeVisible();
  await expect(
    page.getByText('set the play-by deadline to', { exact: false }).first(),
  ).toBeVisible();
});

test('the staff board lists the match with its deadline', async () => {
  const page = admin.page;
  await page.goto('/admin/deadlines');
  await expect(page.getByRole('heading', { name: 'Playoff deadlines' })).toBeVisible();
  const table = page.getByTestId('deadline-table');
  await expect(table.getByRole('link', { name: `${HOME} vs ${AWAY}` })).toBeVisible();
  await expect(table.getByText(/left$/)).toBeVisible();
});

test('a deadline in the past shows as overdue', async () => {
  const page = admin.page;
  await page.goto(`/matches/${matchId}`);
  await page.getByRole('button', { name: 'Deadline', exact: true }).click();
  await page.getByLabel('Set an exact time').check();
  await page.locator('#adminPlayBy').fill('2026-01-01T12:00');
  await Promise.all([
    page.waitForLoadState('networkidle'),
    page.getByRole('button', { name: 'Save Deadline' }).click(),
  ]);
  await expect(page.getByText('Deadline updated')).toBeVisible({ timeout: 20_000 });
  expect((await getPlayBy(matchId))?.toISOString()).toBe('2026-01-01T12:00:00.000Z');
  await expect(page.getByTestId('match-deadline').getByText(/overdue$/)).toBeVisible();
  await expect(page.getByText('The deadline to play this match has passed')).toBeVisible();
});
