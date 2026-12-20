import type { Feature } from '@/lib/feature-report';
export const approvalInstalled = true;
export const approvalFeatures: Feature[] = [
  {
    id: 'task-bridges',
    label: 'Task bridges',
    migration: '053_task_bridges',
    routes: ['/api/v1/task-bridges'],
    description: 'Owner-approved L2 shortcuts to a named task in another root.',
  },
];
