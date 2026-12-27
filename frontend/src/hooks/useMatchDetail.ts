import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiRequest } from '../lib/api';
import { useMatchStore } from '../stores/matchStore';
import type { MatchDetail } from '../types';

export function useMatchDetail(matchId = 'demo') {
  const hydrateBalls = useMatchStore((s) => s.hydrateBalls);

  const query = useQuery({
    queryKey: ['match', matchId],
    queryFn: () => apiRequest<{ match: MatchDetail }>(`/api/matches/${matchId}`),
    refetchInterval: 8000,
    staleTime: 2000,
  });

  useEffect(() => {
    const match = query.data?.match;
    if (match) {
      hydrateBalls(match.recentBalls, match.currentSeq);
    }
  }, [query.data, hydrateBalls]);

  return {
    ...query,
    match: query.data?.match ?? null,
  };
}
