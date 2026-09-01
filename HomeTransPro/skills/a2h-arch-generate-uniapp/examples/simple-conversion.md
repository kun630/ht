# Example: Account and Session Continuity

This example illustrates capability reconstruction. It is not a directory-translation template.

## uniapp Source Shape

```text
<uniapp root>/
├── pages.json
├── manifest.json
├── App.vue
├── pages/
│   ├── login/
│   │   └── login.vue
│   ├── account-settings/
│   │   └── account-settings.vue
│   └── index/
│       └── index.vue
├── components/
│   └── account-card.vue
└── utils/
    ├── account-service.js
    └── session-service.js
```

The `pages/`, `components/`, and `utils/` locations are evidence locations, not authoritative module boundaries. The HarmonyOS modules below are justified by reconstructed product responsibilities rather than file-path correspondence.

## Evidence Interpretation

| uniapp evidence | Interpretation |
|---|---|
| `pages/login/login.vue` and its `pages.json` entry | Independent authentication interface. |
| `pages/account-settings/account-settings.vue` and persisted settings | Independent account-preference interface. |
| `utils/session-service.js` and its lifecycle-triggered synchronization | Independently triggered session-synchronization capability. |
| `utils/account-service.js` | Supporting evidence for account-facing features. |
| `pages/index/index.vue` | Application composition evidence; not necessarily an independent capability. |
| `components/account-card.vue` | Presentational view evidence; usually internal to its owning page, not an independent target leaf. |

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

Both projections preserve the same logical capabilities. Page/component files and service utilities remain internal implementation evidence and do not become target directories.
