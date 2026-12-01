import { sha256 } from "../canonical.js";

const MAX_COURSES = 30;
const MAX_FORUMS = 20;
const DEFAULT_PER_FORUM = 10;
const DEFAULT_CONCURRENCY = 2;
const PREVIEW_LENGTH = 500;

export function createMoodleAnnouncementsAdapter({
  client,
  account,
  courses,
  now = Date.now,
  perForum = DEFAULT_PER_FORUM,
  concurrency = DEFAULT_CONCURRENCY,
}) {
  if (!client || typeof client.listForums !== "function" || typeof client.listDiscussions !== "function") {
    throw new TypeError("Moodle client with forum and discussion reads is required");
  }
  if (!account) throw new TypeError("Moodle account identifier is required");
  if (!Array.isArray(courses)) throw new TypeError("Verified course projection is required");
  if (courses.length > MAX_COURSES) throw new RangeError(`Announcement refresh is limited to ${MAX_COURSES} courses`);
  if (!Number.isInteger(perForum) || perForum < 1 || perForum > 20) {
    throw new RangeError("Announcement per-forum limit must be between 1 and 20");
  }
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) {
    throw new RangeError("Announcement concurrency must be between 1 and 4");
  }

  const normalizedCourses = courses.map((course) => ({
    id: Number(course?.id),
    name: stringValue(course?.name || course?.fullName || course?.displayName || course?.shortName),
  }));
  if (normalizedCourses.some((course) => !Number.isInteger(course.id) || course.id <= 0)) {
    throw new TypeError("Course projection contains an invalid provider id");
  }
  const courseById = new Map(normalizedCourses.map((course) => [course.id, course]));

  return Object.freeze({
    sourceType: "vu_moodle",
    sourceAccount: account,
    readOnly: true,
    async read() {
      const observedUnix = Math.floor(now() / 1000);
      if (normalizedCourses.length === 0) {
        return completeResult({ observedUnix, courseIds: [], forumIds: [], perForum, items: [] });
      }

      const forumsPayload = await client.listForums(normalizedCourses.map((course) => course.id));
      if (!Array.isArray(forumsPayload)) throw new TypeError("Moodle forum response must be an array");
      const forums = forumsPayload
        .filter((forum) => courseById.has(Number(forum?.course)))
        .filter(isAnnouncementForum)
        .map((forum) => normalizeForum(forum, courseById));
      if (forums.length > MAX_FORUMS) {
        throw new RangeError(`Announcement refresh found more than ${MAX_FORUMS} matching forums`);
      }

      const responses = await mapLimit(forums, concurrency, async (forum) => ({
        forum,
        payload: await client.listDiscussions(forum.id, perForum),
      }));
      const items = responses.flatMap(({ forum, payload }) => normalizeDiscussions(forum, payload, perForum));
      return completeResult({
        observedUnix,
        courseIds: normalizedCourses.map((course) => course.id),
        forumIds: forums.map((forum) => forum.id),
        perForum,
        items,
      });
    },
  });
}

export function normalizeDiscussions(forum, payload, perForum = DEFAULT_PER_FORUM) {
  if (!Array.isArray(payload?.discussions)) {
    throw new TypeError("Moodle discussion response lacks discussions");
  }
  return payload.discussions.slice(0, perForum).map((discussion) => {
    const discussionId = positiveIntegerOrNull(discussion?.discussion ?? discussion?.id);
    if (discussionId === null) throw new TypeError("Moodle announcement discussion lacks a valid id");
    const message = plainText(discussion?.message);
    return {
      entityType: "academic_announcement",
      entityKey: `${forum.courseId}:${forum.id}:${discussionId}`,
      payload: {
        id: discussionId,
        courseId: forum.courseId,
        courseName: forum.courseName,
        forumId: forum.id,
        forumName: forum.name,
        title: stringOrNull(discussion?.name || discussion?.subject),
        subject: stringOrNull(discussion?.subject),
        authorDisplay: stringOrNull(discussion?.userfullname || discussion?.userfullnameformatted),
        messagePreview: message ? message.slice(0, PREVIEW_LENGTH) : null,
        messageHash: message ? sha256(message) : null,
        createdUnix: positiveIntegerOrNull(discussion?.created),
        modifiedUnix: positiveIntegerOrNull(discussion?.modified),
        url: safeUrlOrNull(discussion?.discussionurl || discussion?.url),
      },
      evidence: {
        connector: "vu-moodle-connector",
        connectorVersion: "0.1.12",
        moodleFunctions: ["mod_forum_get_forums_by_courses", "mod_forum_get_forum_discussions"],
        courseId: forum.courseId,
        forumId: forum.id,
        discussionId,
        rollingPerForumLimit: perForum,
      },
    };
  });
}

function normalizeForum(forum, courseById) {
  const id = positiveIntegerOrNull(forum?.id);
  const courseId = positiveIntegerOrNull(forum?.course);
  if (id === null || courseId === null || !courseById.has(courseId)) {
    throw new TypeError("Moodle announcement forum lacks a valid id or course");
  }
  return {
    id,
    courseId,
    courseName: courseById.get(courseId).name,
    name: stringValue(forum?.name),
  };
}

function isAnnouncementForum(forum) {
  return forum?.type === "news" || /announce|news|naujien/i.test(String(forum?.name || ""));
}

function completeResult({ observedUnix, courseIds, forumIds, perForum, items }) {
  return {
    complete: true,
    cursor: {
      observed_unix: observedUnix,
      course_ids: courseIds,
      forum_ids: forumIds,
      per_forum_limit: perForum,
      source_scope: "active_courses",
      window_semantics: "latest_discussions_per_announcement_forum",
    },
    items,
  };
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function runWorker() {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runWorker));
  return results;
}

function plainText(value) {
  if (typeof value !== "string") return "";
  return value
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s+/g, "\n")
    .trim();
}

function safeUrlOrNull(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function stringValue(value) {
  return typeof value === "string" ? value : "";
}

function stringOrNull(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function positiveIntegerOrNull(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}
