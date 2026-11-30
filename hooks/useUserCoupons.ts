"use client";

import { useQuery } from "@tanstack/react-query";
import { useAuthUser } from "@/hooks/useAuthUser";
import {
  getUserCoupons,
  userCouponsKey,
} from "@/features/coupons/getUserCoupons";
import type { UserCoupon } from "@/lib/coupons/types";

/**
 * The signed-in customer's coupons.
 *
 * Disabled for guests (`data` stays undefined, `isPending` stays true — callers
 * that care about the guest case check `useAuthUser` themselves, as the profile
 * and checkout do). Coupons only change when XP crosses a level, an order is
 * placed or handed back, so a short stale window is plenty.
 *
 * There is nothing to claim: since migration 20261129000100 a coupon is stored
 * as available the moment the database issues it (XP trigger), so whatever this
 * returns as spendable the checkout and the admin order form can use as is.
 */
export function useUserCoupons() {
  const { user } = useAuthUser();

  return useQuery<UserCoupon[]>({
    queryKey: userCouponsKey(user?.id),
    queryFn: () => getUserCoupons(user!.id),
    enabled: !!user,
    staleTime: 30_000,
  });
}
