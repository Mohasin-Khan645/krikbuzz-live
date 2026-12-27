import bcrypt from 'bcryptjs';
import { PrismaClient, MatchStatus, InningsStatus, Role } from '@prisma/client';

const prisma = new PrismaClient();

const DEMO_MATCH_ID = process.env.DEMO_MATCH_ID || 'demo';
const ADMIN_NAME = process.env.ADMIN_NAME || 'Match Admin';
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'admin@krikbuzz.live').toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'ChangeMeAdmin!2026';

export const DEMO_TEAM_A = {
  name: 'India XI',
  short: 'IND',
  flag: 'IN',
  batters: [
    'R. Sharma',
    'Y. Jaiswal',
    'V. Kohli',
    'S. Yadav',
    'R. Pant',
    'H. Pandya',
    'R. Jadeja',
    'A. Patel',
    'K. Yadav',
    'J. Bumrah',
    'A. Singh',
  ],
  bowlers: ['J. Bumrah', 'A. Singh', 'H. Pandya', 'A. Patel', 'K. Yadav'],
};

export const DEMO_TEAM_B = {
  name: 'Australia XI',
  short: 'AUS',
  flag: 'AU',
  batters: [
    'T. Head',
    'M. Marsh',
    'S. Smith',
    'G. Maxwell',
    'J. Inglis',
    'M. Stoinis',
    'T. David',
    'P. Cummins',
    'M. Starc',
    'A. Zampa',
    'J. Hazlewood',
  ],
  bowlers: ['M. Starc', 'J. Hazlewood', 'P. Cummins', 'A. Zampa', 'G. Maxwell'],
};

async function main() {
  console.log('Seeding Krikbuzz Live database (idempotent)...');

  // 1. Admin account
  const passwordHash = await bcrypt.hash(ADMIN_PASSWORD, 12);
  await prisma.user.upsert({
    where: { email: ADMIN_EMAIL },
    update: {},
    create: {
      name: ADMIN_NAME,
      email: ADMIN_EMAIL,
      passwordHash,
      role: Role.admin,
    },
  });

  // 2. Sample fan account (development/testing only — never seeded in production unless explicitly opted in)
  const shouldSeedSampleFan =
    process.env.NODE_ENV !== 'production' || process.env.SEED_SAMPLE_FAN === 'true';
  if (shouldSeedSampleFan) {
    const fanHash = await bcrypt.hash('FanPass!2026', 12);
    await prisma.user.upsert({
      where: { email: 'fan@krikbuzz.live' },
      update: {},
      create: {
        name: 'Rohan Mehta',
        email: 'fan@krikbuzz.live',
        passwordHash: fanHash,
        role: Role.fan,
      },
    });
  } else {
    console.log('Skipping sample fan account seed in production.');
  }

  // 3. Seed normalized Teams and Demo Series (idempotent, never invents fake live matches)
  const demoSeries = await prisma.series.upsert({
    where: {
      providerName_providerId: {
        providerName: 'demo-simulator',
        providerId: 'india-ai-open-demo',
      },
    },
    update: {},
    create: {
      name: 'India AI Open • Simulated Demo Series',
      shortName: 'AI Open Demo',
      category: 'demo',
      format: 'T20',
      status: 'live',
      isPopular: true,
      isDemo: true,
      providerName: 'demo-simulator',
      providerId: 'india-ai-open-demo',
    },
  });

  await prisma.team.upsert({
    where: { shortName: DEMO_TEAM_A.short },
    update: {},
    create: {
      name: DEMO_TEAM_A.name,
      shortName: DEMO_TEAM_A.short,
      flagCode: DEMO_TEAM_A.flag,
      country: 'India',
      isInternational: true,
    },
  });

  await prisma.team.upsert({
    where: { shortName: DEMO_TEAM_B.short },
    update: {},
    create: {
      name: DEMO_TEAM_B.name,
      shortName: DEMO_TEAM_B.short,
      flagCode: DEMO_TEAM_B.flag,
      country: 'Australia',
      isInternational: true,
    },
  });

  // 4. Always-live demo match (explicitly labelled as simulated demo)
  const existing = await prisma.match.findUnique({ where: { id: DEMO_MATCH_ID } });
  if (!existing) {
    await prisma.match.create({
      data: {
        id: DEMO_MATCH_ID,
        title: 'India XI vs Australia XI — Demo T20',
        seriesId: demoSeries.id,
        seriesName: 'India AI Open • Simulated Live Feed',
        category: 'demo',
        matchNumber: 'Demo 1',
        venue: 'M. Chinnaswamy Stadium, Bengaluru (Demo)',
        format: 'T20',
        oversLimit: 20,
        isDemo: true,
        status: MatchStatus.live,
        teamAName: DEMO_TEAM_A.name,
        teamAShort: DEMO_TEAM_A.short,
        teamAFlag: DEMO_TEAM_A.flag,
        teamBName: DEMO_TEAM_B.name,
        teamBShort: DEMO_TEAM_B.short,
        teamBFlag: DEMO_TEAM_B.flag,
        tossWinner: DEMO_TEAM_A.short,
        tossDecision: 'bat',
        currentSeq: 0,
        currentInnings: 1,
        cycleCount: 1,
        providerName: 'demo-simulator',
        providerId: DEMO_MATCH_ID,
        metadata: {
          rosters: {
            [DEMO_TEAM_A.short]: DEMO_TEAM_A,
            [DEMO_TEAM_B.short]: DEMO_TEAM_B,
          },
          activeState: {
            striker: DEMO_TEAM_A.batters[0],
            nonStriker: DEMO_TEAM_A.batters[1],
            nextBatterIndex: 2,
            bowler: DEMO_TEAM_B.bowlers[0],
            bowlerIndex: 0,
          },
        },
      },
    });

    await prisma.innings.create({
      data: {
        matchId: DEMO_MATCH_ID,
        inningsNumber: 1,
        battingTeam: DEMO_TEAM_A.short,
        bowlingTeam: DEMO_TEAM_B.short,
        status: InningsStatus.active,
      },
    });

    await prisma.matchEvent.create({
      data: {
        matchId: DEMO_MATCH_ID,
        type: 'match_created',
        severity: 'info',
        message: 'Always-live simulated demo match initialized.',
      },
    });
  } else if (!existing.seriesId) {
    await prisma.match.update({
      where: { id: DEMO_MATCH_ID },
      data: {
        seriesId: demoSeries.id,
        category: 'demo',
        providerName: existing.providerName ?? 'demo-simulator',
        providerId: existing.providerId ?? DEMO_MATCH_ID,
      },
    });
  }

  console.log('Seed complete.');
}

main()
  .catch((err) => {
    console.error('Seed failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
