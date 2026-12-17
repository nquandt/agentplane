// Agent Plane in its own resource group (platform ADR 0008), in the deploy shape of platform ADR 0010: this template
// declares the Azure resources, and scripts/deploy.ts drives it (the image, the names, the secrets).
//
// Two modes, because the deploy app of the release workflow is only Contributor of the group:
// - deployBase=true (the owner, `bun scripts/deploy.ts --base-only`): the identity, the log workspace, the Container
//   Apps environment, the storage account, its file share and the private Blob replica container.
// - deployApp=true (each release): only the container app. The base resources are read as `existing`.
//
// The image is in the GitHub Container Registry (ADR 0016): public, so the app pulls it with no credential.
// The storage account allows a shared key: Azure Files uses SMB, and Litestream uses the key for Blob Storage.
//
// The store: by default the SQLite file with the handoff library and Litestream (the replica container). With dbUrl
// (the profile's store.url) the app uses the sqliteless database over Hrana instead: it gets AGENTPLANE_DB_URL and
// AGENTPLANE_DB_TOKEN (a secret) and none of the file store's settings. The share stays (the agent registry), and so
// do the storage account and its replica container (a rollback to the file store restores from them).

param location string = resourceGroup().location
@description('The storage account name: "agentplanest<suffix>".')
param storageName string
param identityName string = 'agentplane-id'
param environmentName string = 'agentplane-env'
param logsName string = 'agentplane-logs'
param shareName string = 'agentplane'
@description('The private Blob container for the Litestream replica.')
param replicaContainerName string = 'sqlite'
param appName string = 'agentplane'

param deployBase bool = false
param deployApp bool = true

@description('The image tag, for example v0.7.2.')
param imageTag string = ''
param tenantId string
param clientId string
param sandUrl string
param sandAudience string
@description('Optional: Switchboard, woken with Sand (src/wake.ts). Empty: no Switchboard ping.')
param switchboardUrl string = ''
@description('Optional: Sand\'s web app (https://<host>). The run view links the Sand session of a run (<URL>/s/<session ID>). Empty: no link.')
param sandWebUrl string = ''
@description('The name of Agent Plane\'s agent-host entry in Sand\'s SAND_SERVICES, whose relay reaches the output tools (docs/runs.md). Empty: a run\'s output is its last message.')
param runToolsGateway string = ''
@description('service:<app ID of Sand\'s managed identity>: the only caller of the output tools. Used with runToolsGateway.')
param runToolsCaller string = ''
@description('1: send a run\'s deadline and turn limit to Sand (Sand S5, 0.23.0 and later). Empty: off.')
param sandSessionLimits string = ''
@description('AGENTPLANE_RUN_SANDBOX_CLEANUP: delete (the default of the app) or keep the Sand sandbox of a run at its end. Empty: the default.')
@allowed(['', 'delete', 'keep'])
param runSandboxCleanup string = ''
@description('AGENTPLANE_ORCHESTRA_APP_ID: the app ID of Orchestra\'s service identity, the only caller of GET /v1/services/orchestra/projects/{key}/agents. Empty: that path answers 404.')
param orchestraAppId string = ''
@description('AGENTPLANE_WEBHOOKS: JSON [{caller, hosts, audience, secretEnv?}], no secret (docs/runs.md, "Webhooks"). Empty: a run with a callback is refused.')
param webhooks string = ''
@secure()
@description('The secrets that the secretEnv of webhooks name: { list: [{ env, secret, value }] }: the variable, the container app secret, the value.')
param webhookSecrets object = {}
@secure()
@description('Optional: the platform status key (64 hex). Empty: the platform status is off (nquandt/platform ADR 0009).')
param platformStatusKey string = ''
@description('Optional: the dashboard IDs (64 hex each, commas). Used only with platformStatusKey.')
param platformDashboardIds string = ''
@description('Optional: the sqliteless database, https://<host>/<db>/ (the profile\'s store.url). Empty: the file store (SQLite file, handoff, Litestream).')
param dbUrl string = ''
@secure()
@description('The bearer token of the database at dbUrl (from AGENTPLANE_DB_TOKEN of the deploy). Used only with dbUrl.')
param dbToken string = ''

var tags = { product: 'agentplane' }
var replicaPath = 'agentplane'
var imageRepository = 'ghcr.io/nquandt/agentplane'
var statusOn = !empty(platformStatusKey) && !empty(platformDashboardIds)
var sqliteless = !empty(dbUrl)

// == Base resources

resource identityNew 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = if (deployBase) {
  name: identityName
  location: location
}

resource logs 'Microsoft.OperationalInsights/workspaces@2023-09-01' = if (deployBase) {
  name: logsName
  location: location
  properties: {
    sku: { name: 'PerGB2018' }
    retentionInDays: 30
  }
}

resource environmentNew 'Microsoft.App/managedEnvironments@2024-03-01' = if (deployBase) {
  name: environmentName
  location: location
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: {
        customerId: logs!.properties.customerId
        sharedKey: logs!.listKeys().primarySharedKey
      }
    }
    workloadProfiles: [{ name: 'Consumption', workloadProfileType: 'Consumption' }]
    zoneRedundant: false
  }
}

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = if (deployBase) {
  name: storageName
  location: location
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    accessTier: 'Hot'
    minimumTlsVersion: 'TLS1_2'
    allowBlobPublicAccess: false
    supportsHttpsTrafficOnly: true
  }
}
resource storageExisting 'Microsoft.Storage/storageAccounts@2023-05-01' existing = if (deployApp) {
  name: storageName
}

resource fileService 'Microsoft.Storage/storageAccounts/fileServices@2023-05-01' existing = if (deployBase) {
  parent: storage
  name: 'default'
}

resource share 'Microsoft.Storage/storageAccounts/fileServices/shares@2023-05-01' = if (deployBase) {
  parent: fileService
  name: shareName
  properties: { shareQuota: 5 }
}
resource blobServiceNew 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' existing = if (deployBase) {
  parent: storage
  name: 'default'
}

resource replicaContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = if (deployBase) {
  parent: blobServiceNew
  name: replicaContainerName
  properties: { publicAccess: 'None' }
}

resource environmentStorage 'Microsoft.App/managedEnvironments/storages@2024-03-01' = if (deployBase) {
  parent: environmentNew
  name: shareName
  properties: {
    azureFile: {
      accountName: storageName
      accountKey: storage!.listKeys().keys[0].value
      shareName: shareName
      accessMode: 'ReadWrite'
    }
  }
  dependsOn: [share]
}

// == The app (each release)

resource identity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = {
  name: identityName
}

resource environment 'Microsoft.App/managedEnvironments@2024-03-01' existing = {
  name: environmentName
}

var runEnv = concat(
  empty(runToolsGateway) ? [] : [{ name: 'AGENTPLANE_RUN_TOOLS_GATEWAY', value: runToolsGateway }],
  empty(runToolsCaller) ? [] : [{ name: 'AGENTPLANE_RUN_TOOLS_CALLER', value: runToolsCaller }],
  empty(sandSessionLimits) ? [] : [{ name: 'AGENTPLANE_SAND_SESSION_LIMITS', value: sandSessionLimits }],
  empty(runSandboxCleanup) ? [] : [{ name: 'AGENTPLANE_RUN_SANDBOX_CLEANUP', value: runSandboxCleanup }],
  empty(orchestraAppId) ? [] : [{ name: 'AGENTPLANE_ORCHESTRA_APP_ID', value: orchestraAppId }],
  empty(webhooks) ? [] : [{ name: 'AGENTPLANE_WEBHOOKS', value: webhooks }],
  map(webhookSecrets.?list ?? [], s => { name: s.env, secretRef: s.secret })
)
// The store's settings: the sqliteless database, or the file with the handoff library and Litestream.
var storeEnv = sqliteless
  ? [
      { name: 'AGENTPLANE_DB_URL', value: dbUrl }
      { name: 'AGENTPLANE_DB_TOKEN', secretRef: 'agentplane-db-token' }
    ]
  : [
      { name: 'AGENTPLANE_DB', value: '/var/lib/agentplane/agentplane.db' }
      { name: 'AGENTPLANE_LEGACY_DB', value: '/data/agentplane.db' }
      { name: 'AGENTPLANE_REPLICA_ACCOUNT', value: storageName }
      { name: 'AGENTPLANE_REPLICA_CONTAINER', value: replicaContainerName }
      { name: 'AGENTPLANE_REPLICA_PATH', value: replicaPath }
      { name: 'LITESTREAM_REPLICA_URL', value: 'abs://${storageName}@${replicaContainerName}/${replicaPath}' }
      { name: 'LITESTREAM_AZURE_ACCOUNT_KEY', secretRef: 'litestream-account-key' }
    ]
var statusEnv = statusOn
  ? [
      { name: 'PLATFORM_STATUS_KEY', secretRef: 'platform-status-key' }
      { name: 'PLATFORM_DASHBOARD_IDS', value: platformDashboardIds }
    ]
  : []

resource app 'Microsoft.App/containerApps@2024-03-01' = if (deployApp) {
  name: appName
  location: location
  tags: union(tags, { version: imageTag })
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: { '${identity.id}': {} }
  }
  properties: {
    environmentId: environment.id
    workloadProfileName: 'Consumption'
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        external: true
        targetPort: 8080
        transport: 'auto'
      }
      secrets: concat(
        statusOn ? [{ name: 'platform-status-key', value: platformStatusKey }] : [],
        map(webhookSecrets.?list ?? [], s => { name: s.secret, value: s.value }),
        sqliteless
          ? [{ name: 'agentplane-db-token', value: dbToken }]
          : [{ name: 'litestream-account-key', value: storageExisting!.listKeys().keys[0].value }]
      )
    }
    template: {
      // Scale to zero: no request for the cooldown (300 s, the default of the platform), no replica. The database is
      // local (the Blob lease elects one writer) or on sqliteless. The registry remains on the file share. maxReplicas
      // stays one: the write lock, the sweeps and the webhook pass are of one process (README, "The two stores").
      scale: {
        minReplicas: 0
        maxReplicas: 1
        rules: [{ name: 'http', http: { metadata: { concurrentRequests: '50' } } }]
      }
      volumes: [
        {
          name: 'data'
          storageType: 'AzureFile'
          storageName: shareName
          mountOptions: 'nobrl,uid=1000,gid=1000,file_mode=0600,dir_mode=0700'
        }
      ]
      containers: [
        {
          name: 'agentplane'
          image: '${imageRepository}:${imageTag}'
          resources: { cpu: json('0.5'), memory: '1Gi' }
          volumeMounts: [{ volumeName: 'data', mountPath: '/data' }]
          env: concat(
            [
              { name: 'AGENTPLANE_REGISTRY', value: '/data/registry' }
              { name: 'AGENTPLANE_VERSION', value: imageTag }
              { name: 'AGENTPLANE_ENVIRONMENT', value: 'dev' }
            ],
            storeEnv,
            [
              { name: 'AGENTPLANE_TENANT_ID', value: tenantId }
              { name: 'AGENTPLANE_CLIENT_ID', value: clientId }
              { name: 'AGENTPLANE_SAND_URL', value: sandUrl }
              { name: 'AGENTPLANE_SAND_AUDIENCE', value: sandAudience }
              { name: 'AZURE_CLIENT_ID', value: identity.properties.clientId }
            ],
            empty(switchboardUrl) ? [] : [{ name: 'AGENTPLANE_SWITCHBOARD_URL', value: switchboardUrl }],
            empty(sandWebUrl) ? [] : [{ name: 'AGENTPLANE_SAND_WEB_URL', value: sandWebUrl }],
            runEnv,
            statusEnv
          )
          probes: [{ type: 'Liveness', httpGet: { path: '/healthz', port: 8080 } }]
        }
      ]
    }
  }
  // Only when the same run also deploys the base resources.
  dependsOn: [environmentStorage]
}

output fqdn string = deployApp ? app!.properties.configuration.ingress.fqdn : ''
output identityClientId string = identity.properties.clientId
