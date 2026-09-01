# Example: Account and Session Continuity

This example illustrates capability reconstruction. It is not a directory-translation template.

## Android Source Shape

```text
app/src/main/
├── AndroidManifest.xml
└── java/com/example/
    ├── account/
    │   ├── AccountHostActivity.kt
    │   ├── LoginFragment.kt
    │   ├── AccountSettingsFragment.kt
    │   └── AccountRepository.kt
    └── session/
        ├── SessionSyncWorker.kt
        ├── SessionRepository.kt
        └── SessionDao.kt
```

The two Android directories are evidence locations, not authoritative module boundaries. The HarmonyOS modules below are justified by reconstructed product responsibilities rather than package-name correspondence.

## Evidence Interpretation

| Android evidence | Interpretation |
|---|---|
| `LoginFragment` and its navigation destination | Independent authentication interface. |
| `AccountSettingsFragment` and persisted settings | Independent account-preference interface. |
| `SessionSyncWorker` and its schedule | Independently triggered session-synchronization capability. |
| `AccountRepository` | Supporting evidence for account-facing features. |
| `SessionRepository` | Data coordination supporting session continuity. |
| `SessionDao` | Persistence implementation evidence; not an automatic target leaf. |
| `AccountHostActivity` | UI host and application-composition evidence; not necessarily an independent capability. |

Normalized capabilities:

```text
Login
AccountSettings
SessionSynchronization
```

## Logical Capability Tree

```text
Account
├── Authentication
│   └── Login
└── Settings
    └── AccountSettings

SessionContinuity
└── SessionSynchronization
```

`Account` is a `BusinessDomain`. `SessionContinuity` is a `CrossCuttingDomain` because session continuity supports several user-facing domains.

## Single-Entry Projection

```text
entry/  # Entry HAP
└── src/
    └── main/
        └── ets/
            ├── Account/
            │   ├── Authentication/
            │   │   └── Login/
            │   └── Settings/
            │       └── AccountSettings/
            └── SessionContinuity/
                └── SessionSynchronization/
```

## Layered Projection

```text
products/
└── DefaultProduct/  # Entry HAP
    └── src/
        └── main/
            └── ets/
                └── AppShell/

features/
└── Account/  # HAR
    └── src/
        └── main/
            └── ets/
                ├── Authentication/
                │   └── Login/
                └── Settings/
                    └── AccountSettings/

common/
└── SessionContinuity/  # HAR
    └── src/
        └── main/
            └── ets/
                └── SessionSynchronization/
```

Both projections preserve the same logical capabilities. Repositories and DAOs remain internal implementation evidence and do not become target directories.
