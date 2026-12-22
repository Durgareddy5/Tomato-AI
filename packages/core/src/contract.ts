/**
 * Names the evaluators' automated tests depend on, byte for byte
 * (docs/ARCHITECTURE.md §16). Defined once; code and the contract test
 * import them from here, so a rename cannot slip through unnoticed.
 */
export const CONTRACT = {
  chatCompletionsPath: '/v1/chat/completions',
  evalTeamPath: '/api/eval/team',
  evalProvidersPath: '/api/eval/providers',
  evalTeamRequestFields: ['rpm', 'budget_inr', 'blocked_topics'] as const,
  evalTeamResponseField: 'api_key',
  evalProvidersResponseField: 'providers',
  chaosHeader: 'X-Tomato-Chaos',
  chaosFailProviderKey: 'fail-provider',
  autoModel: 'auto',
  agentToolNames: [
    'get_order_details',
    'check_refund_eligibility',
    'initiate_refund',
    'notify_customer',
  ] as const,
} as const;
