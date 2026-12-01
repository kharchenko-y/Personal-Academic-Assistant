import assert from "node:assert/strict";
import test from "node:test";
import {
  createMoodleCourseMaterialsAdapter,
  MoodleCourseMaterialError,
  normalizeMoodleCourseMaterial,
} from "../src/adapters/moodle-course-materials.js";

const COURSES = [{ id: 7, name: "WWW Development Technologies" }];
const ACCOUNT = "emokymai.vu.lt";

const CASES = [
  ["resource_files", "listResources", "resources", { id: 11, course: 7, coursemodule: 101, name: "Lecture PDF", intro: "<p>Read this</p>", revision: 3, timemodified: 1000,
    contentfiles: [{ filename: "lecture.pdf", fileurl: "https://emokymai.vu.lt/webservice/pluginfile.php/7/lecture.pdf?token=secret&forcedownload=1", mimetype: "application/pdf", filesize: 123, timemodified: 999 }] }],
  ["pages", "listPages", "pages", { id: 12, course: 7, coursemodule: 102, name: "Instructions", intro: "Intro", content: "<h2>Lab</h2><p>Do task A &amp; B.</p>", revision: 4, timemodified: 1001 }],
  ["urls", "listUrls", "urls", { id: 13, course: 7, coursemodule: 103, name: "Reference", externalurl: "https://example.com/guide?session=secret&chapter=2", timemodified: 1002 }],
  ["labels", "listLabels", "labels", { id: 14, course: 7, coursemodule: 104, name: "Week note", intro: "<b>Bring your laptop.</b>", timemodified: 1003 }],
  ["books", "listBooks", "books", { id: 15, course: 7, coursemodule: 105, name: "Course Book", intro: "Reference chapters", numbering: 1, navstyle: 2, customtitles: 0 }],
];

for (const [surfaceId, method, responseKey, raw] of CASES) {
  test(`${surfaceId} creates a complete privacy-minimal material fact`, async () => {
    let calls = 0;
    const client = {
      async [method](courseIds) {
        calls += 1;
        assert.deepEqual(courseIds, [7]);
        return { [responseKey]: [raw], warnings: [] };
      },
    };
    const adapter = createMoodleCourseMaterialsAdapter({ client, account: ACCOUNT, courses: COURSES, surfaceId, now: () => 2_000_000 });
    const result = await adapter.read();
    assert.equal(calls, 1);
    assert.equal(result.complete, true);
    assert.equal(result.cursor.surface_id, surfaceId);
    assert.deepEqual(result.cursor.course_ids, [7]);
    assert.equal(result.items.length, 1);
    const item = result.items[0];
    assert.equal(item.entityType, "academic_course_material");
    assert.equal(item.payload.courseId, 7);
    assert.equal(item.payload.courseName, "WWW Development Technologies");
    assert.equal(item.payload.name, raw.name);
    assert.equal(item.evidence.courseId, 7);
    assert.equal(JSON.stringify(item).includes("<p>"), false);
  });
}

test("resource file URLs stay Moodle-local and lose credentials", () => {
  const item = normalizeMoodleCourseMaterial({
    surfaceId: "resource_files",
    courses: COURSES,
    account: ACCOUNT,
    raw: {
      id: 11,
      course: 7,
      coursemodule: 101,
      name: "Lecture PDF",
      contentfiles: [{
        filename: "lecture.pdf",
        fileurl: "https://emokymai.vu.lt/webservice/pluginfile.php/7/lecture.pdf?token=secret&wstoken=secret2&forcedownload=1#frag",
        mimetype: "application/pdf",
        filesize: 123,
      }],
    },
  });
  assert.equal(item.payload.files.length, 1);
  assert.equal(item.payload.files[0].url, "https://emokymai.vu.lt/webservice/pluginfile.php/7/lecture.pdf?forcedownload=1");
  assert.equal(JSON.stringify(item).includes("secret"), false);
});

test("external URL keeps safe query data but strips session-like secrets", () => {
  const item = normalizeMoodleCourseMaterial({
    surfaceId: "urls",
    courses: COURSES,
    raw: {
      id: 13,
      course: 7,
      coursemodule: 103,
      name: "Reference",
      externalurl: "https://example.com/guide?chapter=2&session=abc&auth=def#private",
    },
  });
  assert.equal(item.payload.externalUrl, "https://example.com/guide?chapter=2");
});

test("page retains bounded readable text and hash but never raw HTML", () => {
  const long = `<p>${"A".repeat(5_000)}</p>`;
  const item = normalizeMoodleCourseMaterial({
    surfaceId: "pages",
    courses: COURSES,
    raw: { id: 12, course: 7, coursemodule: 102, name: "Instructions", content: long },
  });
  assert.equal(item.payload.contentPreview.length, 4_000);
  assert.equal(typeof item.payload.contentHash, "string");
  assert.equal(item.payload.contentHash.length, 64);
  assert.equal(Object.hasOwn(item.payload, "content"), false);
  assert.equal(JSON.stringify(item).includes("<p>"), false);
});

test("zero verified courses is authoritative empty and performs no provider read", async () => {
  const adapter = createMoodleCourseMaterialsAdapter({
    client: { listPages: async () => assert.fail("provider must not be called") },
    account: ACCOUNT,
    courses: [],
    surfaceId: "pages",
    now: () => 1_000,
  });
  const result = await adapter.read();
  assert.equal(result.complete, true);
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.cursor.course_ids, []);
});

test("provider warnings fail closed rather than asserting authoritative completeness", async () => {
  const adapter = createMoodleCourseMaterialsAdapter({
    client: { listLabels: async () => ({ labels: [], warnings: [{ warningcode: "nopermissions" }] }) },
    account: ACCOUNT,
    courses: COURSES,
    surfaceId: "labels",
  });
  await assert.rejects(
    () => adapter.read(),
    (error) => error instanceof MoodleCourseMaterialError && error.code === "course_material_provider_warning",
  );
});

test("unexpected course and malformed provider shape fail closed", async () => {
  const unexpected = createMoodleCourseMaterialsAdapter({
    client: { listBooks: async () => ({ books: [{ id: 1, course: 999, name: "Wrong course" }], warnings: [] }) },
    account: ACCOUNT,
    courses: COURSES,
    surfaceId: "books",
  });
  await assert.rejects(() => unexpected.read(), (error) => error.code === "unexpected_course_material_course");

  const malformed = createMoodleCourseMaterialsAdapter({
    client: { listResources: async () => ({ warnings: [] }) },
    account: ACCOUNT,
    courses: COURSES,
    surfaceId: "resource_files",
  });
  await assert.rejects(() => malformed.read(), (error) => error.code === "invalid_course_material_provider_shape");
});

test("conflicting duplicate provider identity fails closed", async () => {
  const adapter = createMoodleCourseMaterialsAdapter({
    client: {
      listUrls: async () => ({
        urls: [
          { id: 13, course: 7, name: "A", externalurl: "https://example.com/a" },
          { id: 13, course: 7, name: "B", externalurl: "https://example.com/b" },
        ],
        warnings: [],
      }),
    },
    account: ACCOUNT,
    courses: COURSES,
    surfaceId: "urls",
  });
  await assert.rejects(() => adapter.read(), (error) => error.code === "conflicting_course_material_identity");
});

test("unsupported surface and oversized course scope fail before provider execution", () => {
  assert.throws(
    () => createMoodleCourseMaterialsAdapter({ client: {}, account: ACCOUNT, courses: [], surfaceId: "forum_replies" }),
    (error) => error.code === "unsupported_course_material_surface",
  );
  assert.throws(
    () => createMoodleCourseMaterialsAdapter({
      client: { listPages: async () => ({ pages: [], warnings: [] }) },
      account: ACCOUNT,
      courses: Array.from({ length: 31 }, (_, index) => ({ id: index + 1, name: `C${index + 1}` })),
      surfaceId: "pages",
    }),
    RangeError,
  );
});
