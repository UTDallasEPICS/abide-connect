import fs from 'fs'
import type {
  Language,
  Gender,
  Availability,
  Ethinicity,
  ApprovalStatus,
  Certification,
  UserRole,
  VolunteerArea,
} from '../../prisma/generated/client.ts'
import { PrismaClient } from '../../prisma/generated/client.ts'
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3'

/**
 * Development seed data, run via `pnpm prisma db seed` (and automatically at
 * the end of `pnpm prisma migrate reset`).
 *
 * Reads fixtures from `prisma/seed/*.json` so the sample content can be edited
 * without touching this file. The `Raw*` types below describe those JSON
 * shapes — they are not Prisma types, and the fields differ where the fixture
 * format is more convenient (dates as strings, related records referenced by
 * their fixture id).
 *
 * Every write is an `upsert` keyed on the fixture's own id, so re-running the
 * seed is idempotent and won't duplicate rows or overwrite local edits.
 *
 * This deliberately builds its own PrismaClient rather than importing the
 * singleton from `./prisma`: the seed runs as a standalone script outside
 * Nitro, where the dev-only `globalThis` caching in that module is pointless.
 */

const adapter = new PrismaBetterSqlite3({
  url: process.env.DATABASE_URL,
})
const prisma = new PrismaClient({ adapter })

type RawEvent = {
  id: string
  title: string
  shortDesc: string
  description: string
  startTime: string
  endTime: string
  location: {
    longitude: number
    latitude: number
    address: string
  }
  allowVolunteers: boolean
  allowAttendees: boolean
  eventAssets: string[]
  // Optional volunteer shifts. Blocks are hand-drawn by staff, so they may
  // overlap each other and vary in length.
  timeSlots?: {
    startTime: string
    endTime: string
    capacity: number
    role?: string
    note?: string
    color?: string
  }[]
}

type RawUser = {
  id: string
  name: string
  email: string
  phone: string
  imageURL?: string
  // Optional explicit roles for this user. Defaults to ['USER'] when omitted.
  // Volunteers get 'VOLUNTEER' added automatically when their volunteer
  // profile is seeded, so it doesn't need to be listed here.
  roles?: string[]
  RSVPs: {
    isVolunteer?: boolean
    id: string // eventId
  }[]
}

type RawVolunteer = {
  id: string
  // Optional link to an existing user, by that user's id in users.json.
  // Omit if this volunteer profile has no associated user account.
  userId?: string
  gender?: string
  ethinicity?: string
  languages?: string[]
  availabilities?: string[]
  // Declared areas of service. Also the fallback the hours report attributes
  // by when a log carries no explicit `program` — see `attributeProgram` in
  // `server/utils/reporting.ts`, which only infers when there is exactly one.
  volunteerAreas?: string[]
  certifications: string[]
  hourLogs: {
    event: {
      id: string
    }
    date: string
    hours: number
    approvalStatus: string
    // Grant-reporting dimension. Deliberately absent on some fixtures so the
    // report's inference-and-fallback path gets exercised too.
    program?: string
    comment?: string
    // When the volunteer submitted the log, and when an admin decided it.
    // Both are explicit rather than defaulted because approval latency is
    // measured as `approvedAt - createdAt`; letting `createdAt` default to
    // now() against a backdated `approvedAt` yields negative latencies.
    createdAt?: string
    approvedAt?: string
  }[]
}

type RawSchedule = {
  mobileClinic: {
    id: string
  }
  location: {
    longitude: number
    latitude: number
    address: string
  }
  startTime: string
  endTime: string
}

type RawNotification = {
  id: string
  title: string
  content: string
}

// Ensures a User_Role row exists (active) for the given user/role, without
// clobbering an existing row on re-run.
async function upsertUserRole(userId: string, role: UserRole) {
  await prisma.user_Role.upsert({
    where: { userId_role: { userId, role } },
    update: { active: true },
    create: { userId, role, active: true },
  })
}

/**
 * Seeds every fixture set in dependency order, which is why this is one long
 * sequential function rather than parallel per-entity passes:
 *
 *   events → users (RSVP to events) → volunteers (link to users, log hours
 *   against events) → clinic schedule → notifications (fan out to all users)
 *
 * Reordering these will break the `connect` calls that assume earlier rows
 * already exist.
 */
async function main() {
  // Seed 5 events (3 future, 2 past) + images
  console.log('Seeding events...')
  const rawEvents: RawEvent[] = JSON.parse(
    fs.readFileSync('prisma/seed/events.json').toString(),
  )
  for (const event of rawEvents) {
    const eventResult = await prisma.event.upsert({
      where: { id: event.id },
      update: {},
      create: {
        id: event.id,
        title: event.title,
        shortDesc: event.shortDesc,
        description: event.description,
        startTime: new Date(event.startTime),
        endTime: new Date(event.endTime),
        allowVolunteers: event.allowVolunteers,
        allowAttendees: event.allowAttendees,
        location: {
          connectOrCreate: {
            where: { address: event.location.address },
            create: {
              longitude: event.location.longitude,
              latitude: event.location.latitude,
              address: event.location.address,
            },
          },
        },
        eventAssets: {
          create: event.eventAssets.map(imageUrl => ({ imageUrl })),
        },
        timeSlots: {
          create: (event.timeSlots ?? []).map(slot => ({
            startTime: new Date(slot.startTime),
            endTime: new Date(slot.endTime),
            capacity: slot.capacity,
            role: slot.role ?? null,
            note: slot.note ?? null,
            color: slot.color ?? null,
          })),
        },
      },
    })
    console.log(eventResult)
  }

  // Seed users (gender/ethinicity/languages/availabilities now live on Volunteer, not User)
  console.log('Seeding users...')
  const rawUsers: RawUser[] = JSON.parse(
    fs.readFileSync('prisma/seed/users.json').toString(),
  )
  for (const user of rawUsers) {
    const userResult = await prisma.user.upsert({
      where: { id: user.id },
      update: {},
      create: {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        imageURL: user.imageURL,
        RSVPs: {
          create: user.RSVPs.map(rsvp => ({
            isVolunteer: rsvp.isVolunteer ?? false,
            event: { connect: { id: rsvp.id } },
          })),
        },
      },
    })
    console.log(userResult)

    // Every user gets a USER role by default. Additional roles (e.g. ADMIN)
    // can be declared per-user in users.json via the optional `roles` field.
    const roles = new Set<UserRole>(['USER' as UserRole])
    for (const role of user.roles ?? []) {
      roles.add(role as UserRole)
    }
    for (const role of roles) {
      await upsertUserRole(userResult.id, role)
    }
  }

  // Seed volunteers
  console.log('Seeding volunteers...')
  const rawVolunteers: RawVolunteer[] = JSON.parse(
    fs.readFileSync('prisma/seed/volunteers.json').toString(),
  )
  for (const volunteer of rawVolunteers) {
    if (volunteer.userId) {
      const linkedUserExists = await prisma.user.findUnique({
        where: { id: volunteer.userId },
        select: { id: true },
      })
      if (!linkedUserExists) {
        // NOTE: despite the wording, the link is not actually skipped — the
        // `connect` below still runs and will fail the seed on a dangling id.
        // The warning just surfaces which fixture is at fault first.
        console.warn(
          `Volunteer ${volunteer.id}: no user found for id "${volunteer.userId}", skipping user link.`,
        )
      }
    }

    const volunteerResult = await prisma.volunteer.upsert({
      where: { id: volunteer.id },
      update: {},
      create: {
        id: volunteer.id,
        gender: volunteer.gender as Gender | undefined,
        ethinicity: volunteer.ethinicity as Ethinicity | undefined,
        user: volunteer.userId
          ? { connect: { id: volunteer.userId } }
          : undefined,
        languages: volunteer.languages
          ? {
              create: volunteer.languages.map(lang => ({
                language: lang as Language,
              })),
            }
          : undefined,
        availabilities: volunteer.availabilities
          ? {
              create: volunteer.availabilities.map(avail => ({
                availability: avail as Availability,
              })),
            }
          : undefined,
        volunteerAreas: volunteer.volunteerAreas
          ? {
              create: volunteer.volunteerAreas.map(area => ({
                volunteerArea: area as VolunteerArea,
              })),
            }
          : undefined,
        certifications: {
          create: volunteer.certifications.map(cert => ({
            certification: cert as Certification,
          })),
        },
        hourLogs: {
          create: volunteer.hourLogs.map(log => ({
            date: new Date(log.date),
            hours: log.hours,
            approvalStatus: log.approvalStatus as ApprovalStatus,
            program: log.program as VolunteerArea | undefined,
            comment: log.comment,
            createdAt: log.createdAt ? new Date(log.createdAt) : undefined,
            approvedAt: log.approvedAt ? new Date(log.approvedAt) : undefined,
            event: { connect: { id: log.event.id } },
          })),
        },
      },
    })
    console.log(volunteerResult)

    // Every seeded volunteer profile implies a VOLUNTEER role on the linked
    // user account (in addition to their default USER role).
    if (volunteer.userId) {
      await upsertUserRole(volunteer.userId, 'VOLUNTEER' as UserRole)

      // Backfill RSVP.volunteerId wherever this user already has isVolunteer=true.
      // RSVP.isVolunteer is set at user-seed time; volunteerId can only be wired up
      // now that the Volunteer row exists.
      const linked = await prisma.rSVP.updateMany({
        where: { userId: volunteer.userId, isVolunteer: true },
        data: { volunteerId: volunteerResult.id },
      })
      console.log(
        `Linked ${linked.count} RSVP(s) to volunteer ${volunteerResult.id}`,
      )
    }
  }

  // Seed mobile clinic schedule
  console.log('Seeding mobile clinic schedule...')
  const rawSchedules: RawSchedule[] = JSON.parse(
    fs.readFileSync('prisma/seed/schedule.json').toString(),
  )
  for (const schedule of rawSchedules) {
    const scheduleResult = await prisma.mobile_Clinic_Schedule.upsert({
      where: { startTime: new Date(schedule.startTime) },
      update: {},
      create: {
        startTime: new Date(schedule.startTime),
        endTime: new Date(schedule.endTime),
        location: {
          connectOrCreate: {
            where: { address: schedule.location.address },
            create: {
              longitude: schedule.location.longitude,
              latitude: schedule.location.latitude,
              address: schedule.location.address,
            },
          },
        },
        mobileClinic: {
          connectOrCreate: {
            where: { id: schedule.mobileClinic.id },
            create: { id: schedule.mobileClinic.id },
          },
        },
      },
    })
    console.log(scheduleResult)
  }

  // Seed notifications
  console.log('Seeding notifications...')
  const rawNotifications: RawNotification[] = JSON.parse(
    fs.readFileSync('prisma/seed/notifications.json').toString(),
  )
  const allUsers = await prisma.user.findMany()
  for (const notification of rawNotifications) {
    const notificationResult = await prisma.notification.upsert({
      where: { id: notification.id },
      update: {},
      create: {
        id: notification.id,
        title: notification.title,
        content: notification.content,
      },
    })
    for (const user of allUsers) {
      await prisma.user_Notification.upsert({
        where: {
          userId_notificationId: {
            userId: user.id,
            notificationId: notificationResult.id,
          },
        },
        update: {},
        create: {
          userId: user.id,
          notificationId: notificationResult.id,
        },
      })
    }
    console.log(notificationResult)
  }
}

main()
  .then(async () => {
    await prisma.$disconnect()
  })
  .catch(async (e) => {
    console.error(e)
    await prisma.$disconnect()
    process.exit(1)
  })
