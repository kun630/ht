# Database Schema Recovery Reference

## Goal

`database_design.md` must record the physical schema that the selected uniapp product scope actually uses. Do not stop at database, table, or column names.

## Source Precedence

Use the highest-quality available source:

1. Literal SQLite DDL (complete `CREATE TABLE`/`ALTER TABLE` statements).
2. uni-sqlite `openDatabase` / `executeSql` facts and database metadata.
3. CodeWiki targeted component reads.
4. Direct source inspection for unresolved values.

When sources conflict, prefer the source that represents the effective runtime schema and record the conflict in the work directory.

## Required Column Facts

For each field recover:

- physical column name;
- storage type or affinity;
- primary-key membership;
- foreign-key target;
- nullability;
- auto-generation or autoincrement;
- uniqueness;
- default value;
- check constraint;
- `ON DELETE` and `ON UPDATE` actions.

Use the fixed columns:

```text
字段 | 类型 | 键 | 约束
```

Recommended key notation:

```text
PK
FK -> parent_table.parent_field
PK, FK -> parent_table.parent_field
```

Recommended constraint notation:

```text
NOT NULL, AUTO_INCREMENT
NOT NULL, UNIQUE
DEFAULT 0
CHECK (status IN ('A','B'))
ON DELETE CASCADE, ON UPDATE RESTRICT
```

## uni-sqlite

A uniapp repository usually reaches SQLite through the `uni-sqlite` plugin. Recover the database name (`openDatabase` `name`, or the `{ name }` object form), and prefer a complete literal `CREATE TABLE` in the same source for authoritative columns and constraints. When only an `openDatabase`/`executeSql` call is present without a literal `CREATE TABLE`, record the database as a review-required surface and do not invent tables or columns.

## SQLite

Inspect complete static statements:

- `CREATE TABLE`;
- `ALTER TABLE`;
- `CREATE INDEX` and `CREATE UNIQUE INDEX`;
- migration statements.

Dynamic SQL concatenation requires targeted source review. Do not silently omit unresolved constraints.

## Validation Rule

A table does not need an invented foreign key. The rule is:

> Every key and constraint established by the effective source schema must appear in the document, and the document must not claim physical constraints unsupported by the source.
