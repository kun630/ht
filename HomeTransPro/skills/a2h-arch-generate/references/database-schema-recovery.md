# Database Schema Recovery Reference

## Goal

`database_design.md` must record the physical schema that the selected Android product scope actually uses. Do not stop at database, entity, or table names.

## Source Precedence

Use the highest-quality available source:

1. Room exported schema JSON for the selected database version.
2. Static SQLite DDL and database metadata.
3. Room annotations and entity declarations.
4. LitePal `litepal.xml` plus every mapped model class.
5. CodeWiki targeted component reads.
6. Direct source inspection for unresolved values.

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

## Room

Prefer exported schema. It normally provides columns, primary keys, foreign keys, indices, nullability, and creation SQL.

When using annotations, inspect:

- `@Entity(tableName, primaryKeys, foreignKeys, indices)`;
- `@PrimaryKey(autoGenerate)`;
- `@ColumnInfo(name, defaultValue)`;
- Kotlin or Java nullability;
- migration SQL that changes the effective schema.

Do not treat `@Relation` as proof of a physical foreign-key constraint.

## SQLite

Inspect complete static statements:

- `CREATE TABLE`;
- `ALTER TABLE`;
- `CREATE INDEX` and `CREATE UNIQUE INDEX`;
- migration statements.

Dynamic SQL concatenation requires targeted source review. Do not silently omit unresolved constraints.

## LitePal

Treat `litepal.xml` mappings as the authoritative table list. Read each mapped model class to recover columns and associations. Distinguish ORM object relationships from physical database foreign-key constraints.

LitePal may provide framework-managed identifiers. Confirm the effective schema before documenting an implicit primary key.

## Validation Rule

A table does not need an invented foreign key. The rule is:

> Every key and constraint established by the effective source schema must appear in the document, and the document must not claim physical constraints unsupported by the source.
