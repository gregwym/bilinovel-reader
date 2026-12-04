// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { Db } from "../../app/server/db";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

it("keeps every cached page when upgrading from a version before 0.10.21", () => {
  const dir = mkdtempSync(join(tmpdir(), "bili-db-"));
  dirs.push(dir);
  const file = join(dir, "db.sqlite");
  new Db(file).sql.close();
  const raw = new DatabaseSync(file);
  const latest = Number((raw.prepare("pragma user_version").get() as { user_version: number }).user_version);
  // Back to the schema before the no-op migration (version 3), with pages from before and after 2026-11-04 04:10 UTC.
  raw.exec("drop index chapter_audio_default; alter table chapter_audio rename to chapter_audio_v7; create table chapter_audio as select book_id, chapter_id, profile, file, bytes, duration, updated_at from chapter_audio_v7; drop table chapter_audio_v7; alter table jobs drop column generation_mode; alter table jobs drop column partial; drop table chapter_backup; drop table backup_images; pragma user_version = 3");
  const add = raw.prepare("insert into pages values ('5370', ?, 0, '{}', ?)");
  add.run("288334", Date.parse("2026-11-03T12:00:00Z"));
  add.run("288458", Date.parse("2026-11-04T04:30:00Z"));
  raw.close();

  const db = new Db(file);
  expect(db.all("select chapter_id from pages order by chapter_id")).toEqual([{ chapter_id: "288334" }, { chapter_id: "288458" }]);
  // The no-op keeps the deleting migration's number (4), so later ones keep theirs.
  expect(Number((db.sql.prepare("pragma user_version").get() as { user_version: number }).user_version)).toBe(latest);
  expect(latest).toBe(7);
  db.sql.close();
});

it("migrates existing audio records without changing files, and enforces one default with multiple versions", () => {
  const dir = mkdtempSync(join(tmpdir(), "bili-db-audio-"));
  dirs.push(dir);
  const file = join(dir, "library.db");
  const legacy = new DatabaseSync(file);
  legacy.exec(`create table chapter_audio (
    book_id text not null, chapter_id text not null, profile text not null,
    file text not null, bytes integer not null, duration real, updated_at integer not null,
    primary key (book_id, chapter_id));
    create table jobs (kind text not null, profile text not null); pragma user_version = 6;`);
  legacy.prepare("insert into chapter_audio values(?,?,?,?,?,?,?)").run("10", "100", "fish|s2.1-pro-free|55b8a77225e8423bbde90e0b9c1a85c3", "作者/书/001 章节.mp3", 1234, 60, 111);
  legacy.close();
  const db = new Db(file);
  expect(db.all("select * from chapter_audio")).toEqual([{
    book_id: "10", chapter_id: "100", profile: "fish|s2.1-pro-free|55b8a77225e8423bbde90e0b9c1a85c3",
    file: "作者/书/001 章节.mp3", bytes: 1234, duration: 60, updated_at: 111, is_default: 1,
  }]);
  db.run("insert into chapter_audio values('10','100','fish|s3-pro-free|','作者/书/001 章节 - fish-s3.mp3',4567,61,222,0)");
  expect(db.all("select * from chapter_audio")).toHaveLength(2);
  expect(() => db.run("update chapter_audio set is_default = 1 where profile = 'fish|s3-pro-free|' ")).toThrow(/UNIQUE/);
  db.close();
});
