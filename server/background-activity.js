/** @satisfies {Record<string, {label: string, detail: string, scheduled: boolean}>} */
export const backgroundActivities = {
  'desired-configuration': {
    label: 'Apply reviewed settings',
    detail:
      'FLYTIMP advances reviewed configuration plans. It may restore settings in Intune or save changes to the application profile in FLYTIMP.',
    scheduled: true,
  },
  'device-reports': {
    label: 'Schedule Intune device reports',
    detail:
      'FLYTIMP starts due Intune report collections, including reports used to check whether a rollout or version transition can advance.',
    scheduled: true,
  },
  rollouts: {
    label: 'Advance deployment rings',
    detail:
      'FLYTIMP checks active rollouts against their timing and health rules. When a ring is ready, it can assign the app to the next group in Intune.',
    scheduled: true,
  },
  'version-transitions': {
    label: 'Move assignments to newer versions',
    detail:
      'FLYTIMP advances active version transitions and checks enabled transition policies. An eligible transition can change Intune assignments as groups move to the newer version.',
    scheduled: true,
  },
  'automation-jobs': {
    label: 'Save profiles from automation',
    detail:
      'FLYTIMP applies queued automation plans to application profiles. It may update a profile and clear saved source results if its source changed.',
    scheduled: true,
  },
  'customer-reports': {
    label: 'Prepare customer reports',
    detail:
      'FLYTIMP creates due customer reports and queues their notifications. It also clears expired reports.',
    scheduled: true,
  },
  'update-health-script': {
    label: 'Update health script',
    detail:
      'FLYTIMP checks its Intune device health script against each customer’s Update health settings. It can update the script or its assignments and collect results from Intune.',
    scheduled: true,
  },
  'update-health': {
    label: 'Review update health reports',
    detail:
      'FLYTIMP checks saved Intune device reports for application update problems. It can open or close issues in Update health.',
    scheduled: true,
  },
  'detection-fixes': {
    label: 'Follow up on detection issues',
    detail:
      'FLYTIMP measures detection issues and can propose a fix. It advances fixes allowed by the customer’s policy, which can queue a package build or an Intune content update.',
    scheduled: true,
  },
  'published-content': {
    label: 'Check published packages',
    detail:
      'FLYTIMP compares published packages with current build inputs. It records which Intune apps may need newer package content.',
    scheduled: true,
  },
  'content-refresh-policy': {
    label: 'Plan package refreshes',
    detail:
      'FLYTIMP checks packages marked for a refresh against the customer’s policy. It can ask for review or queue an eligible rebuild or content replacement.',
    scheduled: true,
  },
  'package-revisions': {
    label: 'Package replacements',
    detail:
      'FLYTIMP advances queued package replacements. It can queue a job to update the content of an existing Intune app and record the result.',
    scheduled: true,
  },
  'vm-validation': {
    label: 'Package testing in a lab VM',
    detail:
      'FLYTIMP advances an active package test. It can create, run or clean up the temporary lab VM.',
    scheduled: true,
  },
  'retention-maintenance': {
    label: 'Retention and server cleanup',
    detail:
      'FLYTIMP processes due retention and recovery work and clears expired uploads or other eligible files. Under retention rules, it can also remove older apps from Intune.',
    scheduled: true,
  },
  'storage-cleanup': {
    label: 'Installer records and package cleanup',
    detail:
      'FLYTIMP checks saved installer version evidence and runs package cleanup when due. It can update the evidence or free local disk space under the storage policy.',
    scheduled: true,
  },
  campaigns: {
    label: 'Advance campaigns and bulk assignments',
    detail:
      'FLYTIMP checks the progress of campaigns and bulk assignments. It can queue the next package or Intune delivery job for a customer.',
    scheduled: true,
  },
  'guided-deployments': {
    label: 'Advance guided deployments',
    detail:
      'FLYTIMP advances active guided deployments and checks unfinished assignment handovers. It can queue the next package or Intune assignment job.',
    scheduled: true,
  },
  'intune-recovery': {
    label: 'Recover delivery jobs',
    detail:
      'FLYTIMP checks interrupted Intune uploads and configuration changes and retries eligible delivery work. It also updates records for recovered source checks and retries.',
    scheduled: true,
  },
  'package-jobs': {
    label: 'Queued package jobs',
    detail:
      'FLYTIMP is running queued jobs. Depending on the job, it can check an application source, build a package or change an app or its assignments in Intune.',
    scheduled: false,
  },
  'source-schedules': {
    label: 'Schedule application source checks',
    detail:
      'FLYTIMP checks which subscribed applications are due for a source check. It queues a check for applications without one already pending.',
    scheduled: true,
  },
  'package-worker': {
    label: 'Package and delivery work',
    detail: 'FLYTIMP is processing package or delivery work.',
    scheduled: false,
  },
  'deployment-scheduler': {
    label: 'Scheduled deployment checks',
    detail: 'FLYTIMP is checking which deployment or maintenance tasks are due.',
    scheduled: true,
  },
  'storage-maintenance': {
    label: 'Storage maintenance',
    detail:
      'FLYTIMP is finishing a package cleanup, file move, Intune app removal or database backup operation.',
    scheduled: false,
  },
  'configuration-changes': {
    label: 'Saving platform changes',
    detail: 'FLYTIMP is finishing a request that can change settings or other platform data.',
    scheduled: false,
  },
};

/** @typedef {{activityId: keyof typeof backgroundActivities, startedAt: string, jobId?: string, jobLabel?: string}} WorkerActivity */
