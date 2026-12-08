export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "14.17"
  }
  public: {
    Tables: {
      addresses: {
        Row: {
          canton: string
          created_at: string
          district: string
          exact_address: string
          id: string
          province: string
          references: string | null
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          canton?: string
          created_at?: string
          district?: string
          exact_address?: string
          id?: string
          province: string
          references?: string | null
          updated_at?: string
          user_id: string
        }
        Update: {
          canton?: string
          created_at?: string
          district?: string
          exact_address?: string
          id?: string
          province?: string
          references?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "addresses_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      admin_auth_audit_log: {
        Row: {
          action: string
          actor_id: string | null
          completed_at: string | null
          created_at: string
          error: string | null
          id: number
          new_email: string | null
          orders_synced: number | null
          prior_confirmation_sent_at: string | null
          status: string
          target_email: string
          target_user_id: string
          verification_email: string | null
        }
        ComputedFields: never
        Insert: {
          action: string
          actor_id?: string | null
          completed_at?: string | null
          created_at?: string
          error?: string | null
          id?: never
          new_email?: string | null
          orders_synced?: number | null
          prior_confirmation_sent_at?: string | null
          status?: string
          target_email: string
          target_user_id: string
          verification_email?: string | null
        }
        Update: {
          action?: string
          actor_id?: string | null
          completed_at?: string | null
          created_at?: string
          error?: string | null
          id?: never
          new_email?: string | null
          orders_synced?: number | null
          prior_confirmation_sent_at?: string | null
          status?: string
          target_email?: string
          target_user_id?: string
          verification_email?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "admin_auth_audit_log_actor_id_fkey"
            columns: ["actor_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      avatar_upload_attempts: {
        Row: {
          created_at: string
          id: number
          user_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: never
          user_id: string
        }
        Update: {
          created_at?: string
          id?: never
          user_id?: string
        }
        Relationships: []
      }
      brands: {
        Row: {
          created_at: string
          description: string | null
          id: string
          is_active: boolean
          logo_url: string | null
          name: string
          slug: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          description?: string | null
          id?: string
          is_active?: boolean
          logo_url?: string | null
          name: string
          slug: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          description?: string | null
          id?: string
          is_active?: boolean
          logo_url?: string | null
          name?: string
          slug?: string
          updated_at?: string
        }
        Relationships: []
      }
      cart_items: {
        Row: {
          created_at: string
          id: string
          quantity: number
          updated_at: string
          user_id: string
          variant_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: string
          quantity?: number
          updated_at?: string
          user_id: string
          variant_id: string
        }
        Update: {
          created_at?: string
          id?: string
          quantity?: number
          updated_at?: string
          user_id?: string
          variant_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "cart_items_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "cart_items_variant_id_fkey"
            columns: ["variant_id"]
            isOneToOne: false
            referencedRelation: "product_variants"
            referencedColumns: ["id"]
          },
        ]
      }
      categories: {
        Row: {
          created_at: string
          description: string | null
          id: string
          image_url: string | null
          is_active: boolean
          name: string
          parent_id: string | null
          position: number
          slug: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          description?: string | null
          id?: string
          image_url?: string | null
          is_active?: boolean
          name: string
          parent_id?: string | null
          position?: number
          slug: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          description?: string | null
          id?: string
          image_url?: string | null
          is_active?: boolean
          name?: string
          parent_id?: string | null
          position?: number
          slug?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "categories_parent_id_fkey"
            columns: ["parent_id"]
            isOneToOne: false
            referencedRelation: "categories"
            referencedColumns: ["id"]
          },
        ]
      }
      coupons: {
        Row: {
          code: string
          created_at: string
          created_by: string | null
          description: string | null
          discount_type: string
          discount_value: number
          id: string
          is_active: boolean
          level_required: number
          max_discount_amount: number | null
          min_order_subtotal: number
          name: string
          updated_at: string
          updated_by: string | null
          valid_days: number | null
        }
        ComputedFields: never
        Insert: {
          code: string
          created_at?: string
          created_by?: string | null
          description?: string | null
          discount_type: string
          discount_value: number
          id?: string
          is_active?: boolean
          level_required: number
          max_discount_amount?: number | null
          min_order_subtotal?: number
          name: string
          updated_at?: string
          updated_by?: string | null
          valid_days?: number | null
        }
        Update: {
          code?: string
          created_at?: string
          created_by?: string | null
          description?: string | null
          discount_type?: string
          discount_value?: number
          id?: string
          is_active?: boolean
          level_required?: number
          max_discount_amount?: number | null
          min_order_subtotal?: number
          name?: string
          updated_at?: string
          updated_by?: string | null
          valid_days?: number | null
        }
        Relationships: [
          {
            foreignKeyName: "coupons_created_by_fkey"
            columns: ["created_by"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "coupons_level_required_fkey"
            columns: ["level_required"]
            isOneToOne: false
            referencedRelation: "levels"
            referencedColumns: ["level_number"]
          },
          {
            foreignKeyName: "coupons_updated_by_fkey"
            columns: ["updated_by"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      decant_transformations: {
        Row: {
          created_at: string
          id: string
          ml_generated: number
          performed_by: string
          product_id: string
          quantity_used: number
          source_variant_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: string
          ml_generated: number
          performed_by: string
          product_id: string
          quantity_used: number
          source_variant_id: string
        }
        Update: {
          created_at?: string
          id?: string
          ml_generated?: number
          performed_by?: string
          product_id?: string
          quantity_used?: number
          source_variant_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "dt_performed_by_fkey"
            columns: ["performed_by"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "dt_product_id_fkey"
            columns: ["product_id"]
            isOneToOne: false
            referencedRelation: "products"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "dt_source_variant_fkey"
            columns: ["product_id", "source_variant_id"]
            isOneToOne: false
            referencedRelation: "product_variants"
            referencedColumns: ["product_id", "id"]
          },
        ]
      }
      friend_requests: {
        Row: {
          created_at: string
          id: string
          receiver_id: string
          responded_at: string | null
          sender_id: string
          status: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: string
          receiver_id: string
          responded_at?: string | null
          sender_id: string
          status?: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          id?: string
          receiver_id?: string
          responded_at?: string | null
          sender_id?: string
          status?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "friend_requests_receiver_id_fkey"
            columns: ["receiver_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "friend_requests_sender_id_fkey"
            columns: ["sender_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      friendships: {
        Row: {
          created_at: string
          friend_request_id: string | null
          id: string
          user_id_1: string
          user_id_2: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          friend_request_id?: string | null
          id?: string
          user_id_1: string
          user_id_2: string
        }
        Update: {
          created_at?: string
          friend_request_id?: string | null
          id?: string
          user_id_1?: string
          user_id_2?: string
        }
        Relationships: [
          {
            foreignKeyName: "friendships_friend_request_id_fkey"
            columns: ["friend_request_id"]
            isOneToOne: false
            referencedRelation: "friend_requests"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "friendships_user_id_1_fkey"
            columns: ["user_id_1"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "friendships_user_id_2_fkey"
            columns: ["user_id_2"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      giveaway_audit_log: {
        Row: {
          action: string
          actor_id: string | null
          created_at: string
          details: NonNullable<Json>
          giveaway_id: string | null
          id: number
        }
        ComputedFields: never
        Insert: {
          action: string
          actor_id?: string | null
          created_at?: string
          details?: NonNullable<Json>
          giveaway_id?: string | null
          id?: never
        }
        Update: {
          action?: string
          actor_id?: string | null
          created_at?: string
          details?: NonNullable<Json>
          giveaway_id?: string | null
          id?: never
        }
        Relationships: [
          {
            foreignKeyName: "giveaway_audit_log_actor_id_fkey"
            columns: ["actor_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "giveaway_audit_log_giveaway_id_fkey"
            columns: ["giveaway_id"]
            isOneToOne: false
            referencedRelation: "giveaways"
            referencedColumns: ["id"]
          },
        ]
      }
      giveaway_calculations: {
        Row: {
          calculated_at: string
          calculated_by: string | null
          config_snapshot: NonNullable<Json>
          config_version: number
          eligible_count: number
          giveaway_id: string
          id: string
          ineligible_count: number
          instagram_batch_id: string | null
          instagram_count: number
          krov_count: number
          last_confirmed_at: string
          participant_count: number
          result_hash: string
          seq: number
          tiktok_batch_id: string | null
          tiktok_count: number
          total_entries: number
        }
        ComputedFields: never
        Insert: {
          calculated_at?: string
          calculated_by?: string | null
          config_snapshot: NonNullable<Json>
          config_version: number
          eligible_count: number
          giveaway_id: string
          id?: string
          ineligible_count: number
          instagram_batch_id?: string | null
          instagram_count: number
          krov_count: number
          last_confirmed_at?: string
          participant_count: number
          result_hash: string
          seq?: never
          tiktok_batch_id?: string | null
          tiktok_count: number
          total_entries: number
        }
        Update: {
          calculated_at?: string
          calculated_by?: string | null
          config_snapshot?: NonNullable<Json>
          config_version?: number
          eligible_count?: number
          giveaway_id?: string
          id?: string
          ineligible_count?: number
          instagram_batch_id?: string | null
          instagram_count?: number
          krov_count?: number
          last_confirmed_at?: string
          participant_count?: number
          result_hash?: string
          seq?: never
          tiktok_batch_id?: string | null
          tiktok_count?: number
          total_entries?: number
        }
        Relationships: [
          {
            foreignKeyName: "giveaway_calculations_calculated_by_fkey"
            columns: ["calculated_by"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "giveaway_calculations_giveaway_id_fkey"
            columns: ["giveaway_id"]
            isOneToOne: false
            referencedRelation: "giveaways"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "giveaway_calculations_instagram_batch_id_fkey"
            columns: ["instagram_batch_id"]
            isOneToOne: false
            referencedRelation: "giveaway_import_batches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "giveaway_calculations_tiktok_batch_id_fkey"
            columns: ["tiktok_batch_id"]
            isOneToOne: false
            referencedRelation: "giveaway_import_batches"
            referencedColumns: ["id"]
          },
        ]
      }
      giveaway_draw_entries: {
        Row: {
          draw_id: string
          entries: number
          identity_key: string
          ordinal: number
          participant_id: string
          public_label: string
          source: string
          ticket_from: number
          ticket_to: number
        }
        ComputedFields: never
        Insert: {
          draw_id: string
          entries: number
          identity_key: string
          ordinal: number
          participant_id: string
          public_label: string
          source: string
          ticket_from: number
          ticket_to: number
        }
        Update: {
          draw_id?: string
          entries?: number
          identity_key?: string
          ordinal?: number
          participant_id?: string
          public_label?: string
          source?: string
          ticket_from?: number
          ticket_to?: number
        }
        Relationships: [
          {
            foreignKeyName: "giveaway_draw_entries_draw_id_fkey"
            columns: ["draw_id"]
            isOneToOne: false
            referencedRelation: "giveaway_draws"
            referencedColumns: ["id"]
          },
        ]
      }
      giveaway_draws: {
        Row: {
          calculation_hash: string
          calculation_id: string
          config_version: number
          decided_at: string | null
          decided_by: string | null
          decision_note: string | null
          draw_number: number
          executed_at: string
          executed_by: string | null
          giveaway_id: string
          id: string
          outcome: string
          participant_count: number
          random_sample_hex: string
          random_source: string
          rejected_samples: number
          request_id: string
          result_published_at: string | null
          result_published_by: string | null
          snapshot_hash: string
          total_entries: number
          winner_contact: NonNullable<Json>
          winner_identity_key: string
          winner_ordinal: number
          winner_participant_id: string
          winner_public_label: string
          winner_source: string
          winning_ticket: number
        }
        ComputedFields: never
        Insert: {
          calculation_hash: string
          calculation_id: string
          config_version: number
          decided_at?: string | null
          decided_by?: string | null
          decision_note?: string | null
          draw_number?: number
          executed_at?: string
          executed_by?: string | null
          giveaway_id: string
          id?: string
          outcome?: string
          participant_count: number
          random_sample_hex: string
          random_source: string
          rejected_samples?: number
          request_id: string
          result_published_at?: string | null
          result_published_by?: string | null
          snapshot_hash: string
          total_entries: number
          winner_contact?: NonNullable<Json>
          winner_identity_key: string
          winner_ordinal: number
          winner_participant_id: string
          winner_public_label: string
          winner_source: string
          winning_ticket: number
        }
        Update: {
          calculation_hash?: string
          calculation_id?: string
          config_version?: number
          decided_at?: string | null
          decided_by?: string | null
          decision_note?: string | null
          draw_number?: number
          executed_at?: string
          executed_by?: string | null
          giveaway_id?: string
          id?: string
          outcome?: string
          participant_count?: number
          random_sample_hex?: string
          random_source?: string
          rejected_samples?: number
          request_id?: string
          result_published_at?: string | null
          result_published_by?: string | null
          snapshot_hash?: string
          total_entries?: number
          winner_contact?: NonNullable<Json>
          winner_identity_key?: string
          winner_ordinal?: number
          winner_participant_id?: string
          winner_public_label?: string
          winner_source?: string
          winning_ticket?: number
        }
        Relationships: [
          {
            foreignKeyName: "giveaway_draws_calculation_id_fkey"
            columns: ["calculation_id"]
            isOneToOne: false
            referencedRelation: "giveaway_calculations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "giveaway_draws_decided_by_fkey"
            columns: ["decided_by"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "giveaway_draws_executed_by_fkey"
            columns: ["executed_by"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "giveaway_draws_giveaway_id_fkey"
            columns: ["giveaway_id"]
            isOneToOne: false
            referencedRelation: "giveaways"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "giveaway_draws_result_published_by_fkey"
            columns: ["result_published_by"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "giveaway_draws_winner_participant_id_fkey"
            columns: ["winner_participant_id"]
            isOneToOne: false
            referencedRelation: "giveaway_participants"
            referencedColumns: ["id"]
          },
        ]
      }
      giveaway_eligible_levels: {
        Row: {
          giveaway_id: string
          level_number: number
        }
        ComputedFields: never
        Insert: {
          giveaway_id: string
          level_number: number
        }
        Update: {
          giveaway_id?: string
          level_number?: number
        }
        Relationships: [
          {
            foreignKeyName: "giveaway_eligible_levels_giveaway_id_fkey"
            columns: ["giveaway_id"]
            isOneToOne: false
            referencedRelation: "giveaways"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "giveaway_eligible_levels_level_number_fkey"
            columns: ["level_number"]
            isOneToOne: false
            referencedRelation: "levels"
            referencedColumns: ["level_number"]
          },
        ]
      }
      giveaway_entry_ledger: {
        Row: {
          calculation_id: string
          config_version: number
          created_at: string
          details: NonNullable<Json>
          entries: number
          giveaway_id: string
          id: number
          participant_id: string
          reason: string
          source: string
          source_reference: string
          validation_status: string
        }
        ComputedFields: never
        Insert: {
          calculation_id: string
          config_version: number
          created_at?: string
          details?: NonNullable<Json>
          entries: number
          giveaway_id: string
          id?: never
          participant_id: string
          reason: string
          source: string
          source_reference: string
          validation_status: string
        }
        Update: {
          calculation_id?: string
          config_version?: number
          created_at?: string
          details?: NonNullable<Json>
          entries?: number
          giveaway_id?: string
          id?: never
          participant_id?: string
          reason?: string
          source?: string
          source_reference?: string
          validation_status?: string
        }
        Relationships: [
          {
            foreignKeyName: "giveaway_entry_ledger_calculation_id_fkey"
            columns: ["calculation_id"]
            isOneToOne: false
            referencedRelation: "giveaway_calculations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "giveaway_entry_ledger_giveaway_id_fkey"
            columns: ["giveaway_id"]
            isOneToOne: false
            referencedRelation: "giveaways"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "giveaway_entry_ledger_participant_id_fkey"
            columns: ["participant_id"]
            isOneToOne: false
            referencedRelation: "giveaway_participants"
            referencedColumns: ["id"]
          },
        ]
      }
      giveaway_import_batches: {
        Row: {
          applied_at: string | null
          applied_by: string | null
          base_batch_id: string | null
          closed_at: string | null
          closed_by: string | null
          content_hash: string | null
          created_at: string
          created_by: string | null
          diff_added: number | null
          diff_deactivated: number | null
          diff_unchanged: number | null
          diff_updated: number | null
          duplicate_records: number
          expected_records: number
          failure_reason: string | null
          file_reports: NonNullable<Json>
          giveaway_id: string
          id: string
          invalid_records: number
          issues: NonNullable<Json>
          platform: string
          previewed_at: string | null
          request_id: string
          status: string
          total_records: number
          unique_records: number
          valid_records: number
          giveaway_batch_summary: Json | null
        }
        ComputedFields: "giveaway_batch_summary"
        Insert: {
          applied_at?: string | null
          applied_by?: string | null
          base_batch_id?: string | null
          closed_at?: string | null
          closed_by?: string | null
          content_hash?: string | null
          created_at?: string
          created_by?: string | null
          diff_added?: number | null
          diff_deactivated?: number | null
          diff_unchanged?: number | null
          diff_updated?: number | null
          duplicate_records?: number
          expected_records?: number
          failure_reason?: string | null
          file_reports?: NonNullable<Json>
          giveaway_id: string
          id?: string
          invalid_records?: number
          issues?: NonNullable<Json>
          platform: string
          previewed_at?: string | null
          request_id: string
          status?: string
          total_records?: number
          unique_records?: number
          valid_records?: number
        }
        Update: {
          applied_at?: string | null
          applied_by?: string | null
          base_batch_id?: string | null
          closed_at?: string | null
          closed_by?: string | null
          content_hash?: string | null
          created_at?: string
          created_by?: string | null
          diff_added?: number | null
          diff_deactivated?: number | null
          diff_unchanged?: number | null
          diff_updated?: number | null
          duplicate_records?: number
          expected_records?: number
          failure_reason?: string | null
          file_reports?: NonNullable<Json>
          giveaway_id?: string
          id?: string
          invalid_records?: number
          issues?: NonNullable<Json>
          platform?: string
          previewed_at?: string | null
          request_id?: string
          status?: string
          total_records?: number
          unique_records?: number
          valid_records?: number
        }
        Relationships: [
          {
            foreignKeyName: "giveaway_import_batches_applied_by_fkey"
            columns: ["applied_by"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "giveaway_import_batches_base_batch_id_fkey"
            columns: ["base_batch_id"]
            isOneToOne: false
            referencedRelation: "giveaway_import_batches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "giveaway_import_batches_closed_by_fkey"
            columns: ["closed_by"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "giveaway_import_batches_created_by_fkey"
            columns: ["created_by"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "giveaway_import_batches_giveaway_id_fkey"
            columns: ["giveaway_id"]
            isOneToOne: false
            referencedRelation: "giveaways"
            referencedColumns: ["id"]
          },
        ]
      }
      giveaway_import_records: {
        Row: {
          batch_id: string
          id: number
          normalized_username: string
          profile_url: string | null
          source_timestamp: string | null
          username: string
        }
        ComputedFields: never
        Insert: {
          batch_id: string
          id?: never
          normalized_username: string
          profile_url?: string | null
          source_timestamp?: string | null
          username: string
        }
        Update: {
          batch_id?: string
          id?: never
          normalized_username?: string
          profile_url?: string | null
          source_timestamp?: string | null
          username?: string
        }
        Relationships: [
          {
            foreignKeyName: "giveaway_import_records_batch_id_fkey"
            columns: ["batch_id"]
            isOneToOne: false
            referencedRelation: "giveaway_import_batches"
            referencedColumns: ["id"]
          },
        ]
      }
      giveaway_participants: {
        Row: {
          excluded_at: string | null
          excluded_by: string | null
          exclusion_reason: string | null
          first_seen_at: string
          giveaway_id: string
          id: string
          identity_key: string
          ineligible_reason: string | null
          is_active: boolean
          is_eligible: boolean
          last_calculation_id: string | null
          normalized_username: string | null
          profile_url: string | null
          rank_level: number | null
          source: string
          source_record_id: number | null
          total_entries: number
          updated_at: string
          user_id: string | null
          username: string | null
          giveaway_public_label: string | null
        }
        ComputedFields: "giveaway_public_label"
        Insert: {
          excluded_at?: string | null
          excluded_by?: string | null
          exclusion_reason?: string | null
          first_seen_at?: string
          giveaway_id: string
          id?: string
          identity_key: string
          ineligible_reason?: string | null
          is_active?: boolean
          is_eligible?: boolean
          last_calculation_id?: string | null
          normalized_username?: string | null
          profile_url?: string | null
          rank_level?: number | null
          source: string
          source_record_id?: number | null
          total_entries?: number
          updated_at?: string
          user_id?: string | null
          username?: string | null
        }
        Update: {
          excluded_at?: string | null
          excluded_by?: string | null
          exclusion_reason?: string | null
          first_seen_at?: string
          giveaway_id?: string
          id?: string
          identity_key?: string
          ineligible_reason?: string | null
          is_active?: boolean
          is_eligible?: boolean
          last_calculation_id?: string | null
          normalized_username?: string | null
          profile_url?: string | null
          rank_level?: number | null
          source?: string
          source_record_id?: number | null
          total_entries?: number
          updated_at?: string
          user_id?: string | null
          username?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "giveaway_participants_excluded_by_fkey"
            columns: ["excluded_by"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "giveaway_participants_giveaway_id_fkey"
            columns: ["giveaway_id"]
            isOneToOne: false
            referencedRelation: "giveaways"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "giveaway_participants_last_calculation_id_fkey"
            columns: ["last_calculation_id"]
            isOneToOne: false
            referencedRelation: "giveaway_calculations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "giveaway_participants_source_record_id_fkey"
            columns: ["source_record_id"]
            isOneToOne: false
            referencedRelation: "giveaway_import_records"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "giveaway_participants_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      giveaway_purchase_rules: {
        Row: {
          count_wholesale_orders: boolean
          eligible_statuses: Database["public"]["Enums"]["order_status"][]
          enabled: boolean
          giveaway_id: string
          max_entries: number | null
          metric: string
          period: string
          period_from: string | null
          period_to: string | null
        }
        ComputedFields: never
        Insert: {
          count_wholesale_orders?: boolean
          eligible_statuses?: Database["public"]["Enums"]["order_status"][]
          enabled?: boolean
          giveaway_id: string
          max_entries?: number | null
          metric?: string
          period?: string
          period_from?: string | null
          period_to?: string | null
        }
        Update: {
          count_wholesale_orders?: boolean
          eligible_statuses?: Database["public"]["Enums"]["order_status"][]
          enabled?: boolean
          giveaway_id?: string
          max_entries?: number | null
          metric?: string
          period?: string
          period_from?: string | null
          period_to?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "giveaway_purchase_rules_giveaway_id_fkey"
            columns: ["giveaway_id"]
            isOneToOne: true
            referencedRelation: "giveaways"
            referencedColumns: ["id"]
          },
        ]
      }
      giveaway_purchase_tiers: {
        Row: {
          entries: number
          giveaway_id: string
          id: string
          min_value: number
        }
        ComputedFields: never
        Insert: {
          entries: number
          giveaway_id: string
          id?: string
          min_value: number
        }
        Update: {
          entries?: number
          giveaway_id?: string
          id?: string
          min_value?: number
        }
        Relationships: [
          {
            foreignKeyName: "giveaway_purchase_tiers_giveaway_id_fkey"
            columns: ["giveaway_id"]
            isOneToOne: false
            referencedRelation: "giveaways"
            referencedColumns: ["id"]
          },
        ]
      }
      giveaway_source_configs: {
        Row: {
          base_entries: number
          enabled: boolean
          giveaway_id: string
          source: string
        }
        ComputedFields: never
        Insert: {
          base_entries?: number
          enabled?: boolean
          giveaway_id: string
          source: string
        }
        Update: {
          base_entries?: number
          enabled?: boolean
          giveaway_id?: string
          source?: string
        }
        Relationships: [
          {
            foreignKeyName: "giveaway_source_configs_giveaway_id_fkey"
            columns: ["giveaway_id"]
            isOneToOne: false
            referencedRelation: "giveaways"
            referencedColumns: ["id"]
          },
        ]
      }
      giveaway_steps: {
        Row: {
          created_at: string
          description: string
          giveaway_id: string
          id: string
          image_url: string | null
          is_required: boolean
          position: number
          title: string
          validation_method: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          description?: string
          giveaway_id: string
          id?: string
          image_url?: string | null
          is_required?: boolean
          position: number
          title: string
          validation_method?: string
        }
        Update: {
          created_at?: string
          description?: string
          giveaway_id?: string
          id?: string
          image_url?: string | null
          is_required?: boolean
          position?: number
          title?: string
          validation_method?: string
        }
        Relationships: [
          {
            foreignKeyName: "giveaway_steps_giveaway_id_fkey"
            columns: ["giveaway_id"]
            isOneToOne: false
            referencedRelation: "giveaways"
            referencedColumns: ["id"]
          },
        ]
      }
      giveaways: {
        Row: {
          audience: string
          cancel_reason: string | null
          cancelled_at: string | null
          cancelled_by: string | null
          card_image_url: string | null
          config_version: number
          cover_image_url: string | null
          created_at: string
          created_by: string | null
          description: string
          display_order: number
          ends_at: string
          id: string
          prize_description: string
          prize_title: string
          prize_value_crc: number | null
          published_at: string | null
          require_verified_email: boolean
          short_description: string
          slug: string
          starts_at: string
          status: string
          terms: string
          title: string
          updated_at: string
          updated_by: string | null
          giveaway_assert_imports_open: undefined | null
        }
        ComputedFields: "giveaway_assert_imports_open"
        Insert: {
          audience?: string
          cancel_reason?: string | null
          cancelled_at?: string | null
          cancelled_by?: string | null
          card_image_url?: string | null
          config_version?: number
          cover_image_url?: string | null
          created_at?: string
          created_by?: string | null
          description?: string
          display_order?: number
          ends_at: string
          id?: string
          prize_description?: string
          prize_title: string
          prize_value_crc?: number | null
          published_at?: string | null
          require_verified_email?: boolean
          short_description?: string
          slug: string
          starts_at: string
          status?: string
          terms?: string
          title: string
          updated_at?: string
          updated_by?: string | null
        }
        Update: {
          audience?: string
          cancel_reason?: string | null
          cancelled_at?: string | null
          cancelled_by?: string | null
          card_image_url?: string | null
          config_version?: number
          cover_image_url?: string | null
          created_at?: string
          created_by?: string | null
          description?: string
          display_order?: number
          ends_at?: string
          id?: string
          prize_description?: string
          prize_title?: string
          prize_value_crc?: number | null
          published_at?: string | null
          require_verified_email?: boolean
          short_description?: string
          slug?: string
          starts_at?: string
          status?: string
          terms?: string
          title?: string
          updated_at?: string
          updated_by?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "giveaways_cancelled_by_fkey"
            columns: ["cancelled_by"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "giveaways_created_by_fkey"
            columns: ["created_by"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "giveaways_updated_by_fkey"
            columns: ["updated_by"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      levels: {
        Row: {
          created_at: string
          level_number: number
          name: string
          required_xp: number
          updated_at: string
          updated_by: string | null
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          level_number: number
          name: string
          required_xp: number
          updated_at?: string
          updated_by?: string | null
        }
        Update: {
          created_at?: string
          level_number?: number
          name?: string
          required_xp?: number
          updated_at?: string
          updated_by?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "levels_updated_by_fkey"
            columns: ["updated_by"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      loyalty_audit_log: {
        Row: {
          action: string
          actor_id: string | null
          after: Json | null
          before: Json | null
          created_at: string
          id: number
          target_id: string | null
        }
        ComputedFields: never
        Insert: {
          action: string
          actor_id?: string | null
          after?: Json | null
          before?: Json | null
          created_at?: string
          id?: never
          target_id?: string | null
        }
        Update: {
          action?: string
          actor_id?: string | null
          after?: Json | null
          before?: Json | null
          created_at?: string
          id?: never
          target_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "loyalty_audit_log_actor_id_fkey"
            columns: ["actor_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      order_account_links: {
        Row: {
          created_at: string
          id: number
          linked_by: string | null
          order_id: string
          order_status_at_link: string
          user_id: string
          xp_awarded: number
          xp_status: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: never
          linked_by?: string | null
          order_id: string
          order_status_at_link: string
          user_id: string
          xp_awarded?: number
          xp_status: string
        }
        Update: {
          created_at?: string
          id?: never
          linked_by?: string | null
          order_id?: string
          order_status_at_link?: string
          user_id?: string
          xp_awarded?: number
          xp_status?: string
        }
        Relationships: [
          {
            foreignKeyName: "order_account_links_linked_by_fkey"
            columns: ["linked_by"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "order_account_links_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "order_account_links_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      order_combo_deductions: {
        Row: {
          combo_variant_id: string
          created_at: string
          id: string
          ml_per_unit: number
          ml_total: number | null
          order_id: string
          quantity: number
          source_brand: string | null
          source_name: string
          source_product_id: string
        }
        ComputedFields: never
        Insert: {
          combo_variant_id: string
          created_at?: string
          id?: string
          ml_per_unit: number
          ml_total?: never
          order_id: string
          quantity: number
          source_brand?: string | null
          source_name: string
          source_product_id: string
        }
        Update: {
          combo_variant_id?: string
          created_at?: string
          id?: string
          ml_per_unit?: number
          ml_total?: never
          order_id?: string
          quantity?: number
          source_brand?: string | null
          source_name?: string
          source_product_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "order_combo_deductions_combo_variant_id_fkey"
            columns: ["combo_variant_id"]
            isOneToOne: false
            referencedRelation: "product_variants"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "order_combo_deductions_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "order_combo_deductions_source_product_id_fkey"
            columns: ["source_product_id"]
            isOneToOne: false
            referencedRelation: "products"
            referencedColumns: ["id"]
          },
        ]
      }
      order_items: {
        Row: {
          brand_name: string
          created_at: string
          id: string
          line_total: number
          order_id: string
          physical_quantity: number | null
          product_name: string
          product_type: Database["public"]["Enums"]["product_type"]
          quantity: number
          size_ml: number
          sku: string
          supplier_quantity: number
          unit_price: number
          variant_id: string | null
          was_wholesale_price: boolean
        }
        ComputedFields: never
        Insert: {
          brand_name: string
          created_at?: string
          id?: string
          line_total: number
          order_id: string
          physical_quantity?: never
          product_name: string
          product_type: Database["public"]["Enums"]["product_type"]
          quantity: number
          size_ml: number
          sku: string
          supplier_quantity?: number
          unit_price: number
          variant_id?: string | null
          was_wholesale_price?: boolean
        }
        Update: {
          brand_name?: string
          created_at?: string
          id?: string
          line_total?: number
          order_id?: string
          physical_quantity?: never
          product_name?: string
          product_type?: Database["public"]["Enums"]["product_type"]
          quantity?: number
          size_ml?: number
          sku?: string
          supplier_quantity?: number
          unit_price?: number
          variant_id?: string | null
          was_wholesale_price?: boolean
        }
        Relationships: [
          {
            foreignKeyName: "order_items_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "order_items_variant_id_fkey"
            columns: ["variant_id"]
            isOneToOne: false
            referencedRelation: "product_variants"
            referencedColumns: ["id"]
          },
        ]
      }
      order_notifications: {
        Row: {
          attempts: number
          created_at: string
          error_message: string | null
          id: string
          notification_type: string
          order_id: string
          provider_message_id: string | null
          sent_at: string | null
          status: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          attempts?: number
          created_at?: string
          error_message?: string | null
          id?: string
          notification_type: string
          order_id: string
          provider_message_id?: string | null
          sent_at?: string | null
          status?: string
          updated_at?: string
        }
        Update: {
          attempts?: number
          created_at?: string
          error_message?: string | null
          id?: string
          notification_type?: string
          order_id?: string
          provider_message_id?: string | null
          sent_at?: string | null
          status?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "order_notifications_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
        ]
      }
      orders: {
        Row: {
          billing_company_name: string | null
          billing_tax_id: string | null
          created_at: string
          created_by_admin_id: string | null
          customer_email: string | null
          customer_name: string
          customer_phone: string
          discount: number
          id: string
          is_wholesale_order: boolean
          notes: string | null
          order_number: number
          order_status: Database["public"]["Enums"]["order_status"]
          paid_at: string | null
          payment_provider: string | null
          payment_reference: string | null
          payment_status: Database["public"]["Enums"]["payment_status"]
          shipping_address: string
          shipping_canton: string
          shipping_cost: number
          shipping_district: string
          shipping_method: string | null
          shipping_province: string
          shipping_reference: string | null
          source: string
          subtotal: number
          tax: number
          total: number
          updated_at: string
          user_coupon_id: string | null
          user_id: string | null
        }
        ComputedFields: never
        Insert: {
          billing_company_name?: string | null
          billing_tax_id?: string | null
          created_at?: string
          created_by_admin_id?: string | null
          customer_email?: string | null
          customer_name: string
          customer_phone: string
          discount?: number
          id?: string
          is_wholesale_order?: boolean
          notes?: string | null
          order_number?: never
          order_status?: Database["public"]["Enums"]["order_status"]
          paid_at?: string | null
          payment_provider?: string | null
          payment_reference?: string | null
          payment_status?: Database["public"]["Enums"]["payment_status"]
          shipping_address: string
          shipping_canton: string
          shipping_cost?: number
          shipping_district: string
          shipping_method?: string | null
          shipping_province: string
          shipping_reference?: string | null
          source?: string
          subtotal: number
          tax?: number
          total: number
          updated_at?: string
          user_coupon_id?: string | null
          user_id?: string | null
        }
        Update: {
          billing_company_name?: string | null
          billing_tax_id?: string | null
          created_at?: string
          created_by_admin_id?: string | null
          customer_email?: string | null
          customer_name?: string
          customer_phone?: string
          discount?: number
          id?: string
          is_wholesale_order?: boolean
          notes?: string | null
          order_number?: never
          order_status?: Database["public"]["Enums"]["order_status"]
          paid_at?: string | null
          payment_provider?: string | null
          payment_reference?: string | null
          payment_status?: Database["public"]["Enums"]["payment_status"]
          shipping_address?: string
          shipping_canton?: string
          shipping_cost?: number
          shipping_district?: string
          shipping_method?: string | null
          shipping_province?: string
          shipping_reference?: string | null
          source?: string
          subtotal?: number
          tax?: number
          total?: number
          updated_at?: string
          user_coupon_id?: string | null
          user_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "orders_created_by_admin_id_fkey"
            columns: ["created_by_admin_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "orders_user_coupon_id_fkey"
            columns: ["user_coupon_id"]
            isOneToOne: true
            referencedRelation: "user_coupons"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "orders_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      processed_webhooks: {
        Row: {
          attempts: number
          effects_applied_at: string | null
          event_id: string
          event_type: string | null
          id: string
          last_error: string | null
          locked_until: string | null
          order_id: string | null
          outcome: string | null
          payload_hash: string | null
          payment_intent_id: string | null
          processed_at: string | null
          provider: string
          received_at: string
          status: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          attempts?: number
          effects_applied_at?: string | null
          event_id: string
          event_type?: string | null
          id?: string
          last_error?: string | null
          locked_until?: string | null
          order_id?: string | null
          outcome?: string | null
          payload_hash?: string | null
          payment_intent_id?: string | null
          processed_at?: string | null
          provider: string
          received_at?: string
          status?: string
          updated_at?: string
        }
        Update: {
          attempts?: number
          effects_applied_at?: string | null
          event_id?: string
          event_type?: string | null
          id?: string
          last_error?: string | null
          locked_until?: string | null
          order_id?: string | null
          outcome?: string | null
          payload_hash?: string | null
          payment_intent_id?: string | null
          processed_at?: string | null
          provider?: string
          received_at?: string
          status?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "processed_webhooks_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
        ]
      }
      product_categories: {
        Row: {
          category_id: string
          product_id: string
        }
        ComputedFields: never
        Insert: {
          category_id: string
          product_id: string
        }
        Update: {
          category_id?: string
          product_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "product_categories_category_id_fkey"
            columns: ["category_id"]
            isOneToOne: false
            referencedRelation: "categories"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "product_categories_product_id_fkey"
            columns: ["product_id"]
            isOneToOne: false
            referencedRelation: "products"
            referencedColumns: ["id"]
          },
        ]
      }
      product_combo_items: {
        Row: {
          combo_product_id: string
          created_at: string
          position: number
          source_product_id: string
        }
        ComputedFields: never
        Insert: {
          combo_product_id: string
          created_at?: string
          position?: number
          source_product_id: string
        }
        Update: {
          combo_product_id?: string
          created_at?: string
          position?: number
          source_product_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "product_combo_items_combo_product_id_fkey"
            columns: ["combo_product_id"]
            isOneToOne: false
            referencedRelation: "products"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "product_combo_items_source_product_id_fkey"
            columns: ["source_product_id"]
            isOneToOne: false
            referencedRelation: "products"
            referencedColumns: ["id"]
          },
        ]
      }
      product_gender_category_backup: {
        Row: {
          agreed_with_gender: boolean
          backed_up_at: string
          category_id: string
          category_slug: string
          product_gender: string | null
          product_id: string
        }
        ComputedFields: never
        Insert: {
          agreed_with_gender: boolean
          backed_up_at?: string
          category_id: string
          category_slug: string
          product_gender?: string | null
          product_id: string
        }
        Update: {
          agreed_with_gender?: boolean
          backed_up_at?: string
          category_id?: string
          category_slug?: string
          product_gender?: string | null
          product_id?: string
        }
        Relationships: []
      }
      product_images: {
        Row: {
          alt_text: string | null
          created_at: string
          id: string
          position: number
          product_id: string
          url: string
          variant_id: string | null
        }
        ComputedFields: never
        Insert: {
          alt_text?: string | null
          created_at?: string
          id?: string
          position?: number
          product_id: string
          url: string
          variant_id?: string | null
        }
        Update: {
          alt_text?: string | null
          created_at?: string
          id?: string
          position?: number
          product_id?: string
          url?: string
          variant_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "product_images_product_id_fkey"
            columns: ["product_id"]
            isOneToOne: false
            referencedRelation: "products"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "product_images_variant_fkey"
            columns: ["product_id", "variant_id"]
            isOneToOne: false
            referencedRelation: "product_variants"
            referencedColumns: ["product_id", "id"]
          },
        ]
      }
      product_variants: {
        Row: {
          created_at: string
          id: string
          is_active: boolean
          is_on_offer: boolean
          is_wholesale_enabled: boolean
          min_wholesale_quantity: number | null
          offer_price: number | null
          position: number
          price: number
          product_id: string
          product_type: Database["public"]["Enums"]["product_type"]
          size_ml: number
          sku: string
          stock: number
          supplier_available: boolean
          supplier_checked_at: string | null
          updated_at: string
          wholesale_price: number | null
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: string
          is_active?: boolean
          is_on_offer?: boolean
          is_wholesale_enabled?: boolean
          min_wholesale_quantity?: number | null
          offer_price?: number | null
          position?: number
          price: number
          product_id: string
          product_type: Database["public"]["Enums"]["product_type"]
          size_ml: number
          sku: string
          stock?: number
          supplier_available?: boolean
          supplier_checked_at?: string | null
          updated_at?: string
          wholesale_price?: number | null
        }
        Update: {
          created_at?: string
          id?: string
          is_active?: boolean
          is_on_offer?: boolean
          is_wholesale_enabled?: boolean
          min_wholesale_quantity?: number | null
          offer_price?: number | null
          position?: number
          price?: number
          product_id?: string
          product_type?: Database["public"]["Enums"]["product_type"]
          size_ml?: number
          sku?: string
          stock?: number
          supplier_available?: boolean
          supplier_checked_at?: string | null
          updated_at?: string
          wholesale_price?: number | null
        }
        Relationships: [
          {
            foreignKeyName: "product_variants_product_id_fkey"
            columns: ["product_id"]
            isOneToOne: false
            referencedRelation: "products"
            referencedColumns: ["id"]
          },
        ]
      }
      products: {
        Row: {
          brand_id: string
          concentration: string | null
          created_at: string
          decant_stock_ml: number
          description: string | null
          featured_variant_id: string | null
          gender: string | null
          id: string
          is_active: boolean
          is_trending: boolean
          name: string
          notes_base: string | null
          notes_middle: string | null
          notes_top: string | null
          slug: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          brand_id: string
          concentration?: string | null
          created_at?: string
          decant_stock_ml?: number
          description?: string | null
          featured_variant_id?: string | null
          gender?: string | null
          id?: string
          is_active?: boolean
          is_trending?: boolean
          name: string
          notes_base?: string | null
          notes_middle?: string | null
          notes_top?: string | null
          slug: string
          updated_at?: string
        }
        Update: {
          brand_id?: string
          concentration?: string | null
          created_at?: string
          decant_stock_ml?: number
          description?: string | null
          featured_variant_id?: string | null
          gender?: string | null
          id?: string
          is_active?: boolean
          is_trending?: boolean
          name?: string
          notes_base?: string | null
          notes_middle?: string | null
          notes_top?: string | null
          slug?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "fk_featured_variant"
            columns: ["featured_variant_id"]
            isOneToOne: false
            referencedRelation: "product_variants"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "products_brand_id_fkey"
            columns: ["brand_id"]
            isOneToOne: false
            referencedRelation: "brands"
            referencedColumns: ["id"]
          },
        ]
      }
      profile_experience_events: {
        Row: {
          created_at: string
          id: string
          order_id: string
          user_id: string
          xp_earned: number
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: string
          order_id: string
          user_id: string
          xp_earned: number
        }
        Update: {
          created_at?: string
          id?: string
          order_id?: string
          user_id?: string
          xp_earned?: number
        }
        Relationships: [
          {
            foreignKeyName: "profile_experience_events_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: true
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "profile_experience_events_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      profile_level_unlocks: {
        Row: {
          level_number: number
          required_xp_at_unlock: number
          source: string
          unlocked_at: string
          user_id: string
          xp_at_unlock: number
        }
        ComputedFields: never
        Insert: {
          level_number: number
          required_xp_at_unlock: number
          source: string
          unlocked_at?: string
          user_id: string
          xp_at_unlock: number
        }
        Update: {
          level_number?: number
          required_xp_at_unlock?: number
          source?: string
          unlocked_at?: string
          user_id?: string
          xp_at_unlock?: number
        }
        Relationships: [
          {
            foreignKeyName: "profile_level_unlocks_level_number_fkey"
            columns: ["level_number"]
            isOneToOne: false
            referencedRelation: "levels"
            referencedColumns: ["level_number"]
          },
          {
            foreignKeyName: "profile_level_unlocks_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      profile_xp_adjustments: {
        Row: {
          balance_after: number
          balance_before: number
          created_at: string
          created_by: string | null
          delta: number
          id: string
          reason: string | null
          user_id: string
        }
        ComputedFields: never
        Insert: {
          balance_after: number
          balance_before: number
          created_at?: string
          created_by?: string | null
          delta: number
          id?: string
          reason?: string | null
          user_id: string
        }
        Update: {
          balance_after?: number
          balance_before?: number
          created_at?: string
          created_by?: string | null
          delta?: number
          id?: string
          reason?: string | null
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "profile_xp_adjustments_created_by_fkey"
            columns: ["created_by"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "profile_xp_adjustments_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      profiles: {
        Row: {
          avatar_url: string | null
          created_at: string
          experience_points: number
          full_name: string | null
          id: string
          is_profile_public: boolean
          phone: string | null
          role: Database["public"]["Enums"]["user_role"]
          show_in_ranking: boolean
          updated_at: string
          username: string | null
        }
        ComputedFields: never
        Insert: {
          avatar_url?: string | null
          created_at?: string
          experience_points?: number
          full_name?: string | null
          id: string
          is_profile_public?: boolean
          phone?: string | null
          role?: Database["public"]["Enums"]["user_role"]
          show_in_ranking?: boolean
          updated_at?: string
          username?: string | null
        }
        Update: {
          avatar_url?: string | null
          created_at?: string
          experience_points?: number
          full_name?: string | null
          id?: string
          is_profile_public?: boolean
          phone?: string | null
          role?: Database["public"]["Enums"]["user_role"]
          show_in_ranking?: boolean
          updated_at?: string
          username?: string | null
        }
        Relationships: []
      }
      shipping_zone_cantons: {
        Row: {
          canton_code: string
          canton_name: string
          province_code: string
          province_name: string
          zone_id: string
        }
        ComputedFields: never
        Insert: {
          canton_code: string
          canton_name: string
          province_code: string
          province_name: string
          zone_id: string
        }
        Update: {
          canton_code?: string
          canton_name?: string
          province_code?: string
          province_name?: string
          zone_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "shipping_zone_cantons_zone_id_fkey"
            columns: ["zone_id"]
            isOneToOne: false
            referencedRelation: "shipping_zones"
            referencedColumns: ["id"]
          },
        ]
      }
      shipping_zones: {
        Row: {
          base_cost: number
          code: string
          created_at: string
          free_shipping_threshold: number | null
          id: string
          is_active: boolean
          name: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          base_cost: number
          code: string
          created_at?: string
          free_shipping_threshold?: number | null
          id?: string
          is_active?: boolean
          name: string
          updated_at?: string
        }
        Update: {
          base_cost?: number
          code?: string
          created_at?: string
          free_shipping_threshold?: number | null
          id?: string
          is_active?: boolean
          name?: string
          updated_at?: string
        }
        Relationships: []
      }
      stock_movements: {
        Row: {
          created_at: string
          delta: number | null
          id: string
          ml_delta: number | null
          new_ml: number | null
          new_stock: number | null
          notes: string | null
          performed_by: string | null
          previous_ml: number | null
          previous_stock: number | null
          product_id: string | null
          reason: Database["public"]["Enums"]["stock_movement_reason"]
          reference_id: string | null
          variant_id: string | null
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          delta?: number | null
          id?: string
          ml_delta?: number | null
          new_ml?: number | null
          new_stock?: number | null
          notes?: string | null
          performed_by?: string | null
          previous_ml?: number | null
          previous_stock?: number | null
          product_id?: string | null
          reason: Database["public"]["Enums"]["stock_movement_reason"]
          reference_id?: string | null
          variant_id?: string | null
        }
        Update: {
          created_at?: string
          delta?: number | null
          id?: string
          ml_delta?: number | null
          new_ml?: number | null
          new_stock?: number | null
          notes?: string | null
          performed_by?: string | null
          previous_ml?: number | null
          previous_stock?: number | null
          product_id?: string | null
          reason?: Database["public"]["Enums"]["stock_movement_reason"]
          reference_id?: string | null
          variant_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "stock_movements_performed_by_fkey"
            columns: ["performed_by"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "stock_movements_product_id_fkey"
            columns: ["product_id"]
            isOneToOne: false
            referencedRelation: "products"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "stock_movements_variant_id_fkey"
            columns: ["variant_id"]
            isOneToOne: false
            referencedRelation: "product_variants"
            referencedColumns: ["id"]
          },
        ]
      }
      supplier_alerts: {
        Row: {
          alert_type: string
          first_raised_at: string
          is_active: boolean
          last_detail: string | null
          last_notified_at: string | null
          last_raised_at: string
          occurrences: number
          resolved_at: string | null
          supplier_id: string
        }
        ComputedFields: never
        Insert: {
          alert_type: string
          first_raised_at?: string
          is_active?: boolean
          last_detail?: string | null
          last_notified_at?: string | null
          last_raised_at?: string
          occurrences?: number
          resolved_at?: string | null
          supplier_id: string
        }
        Update: {
          alert_type?: string
          first_raised_at?: string
          is_active?: boolean
          last_detail?: string | null
          last_notified_at?: string | null
          last_raised_at?: string
          occurrences?: number
          resolved_at?: string | null
          supplier_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "supplier_alerts_supplier_id_fkey"
            columns: ["supplier_id"]
            isOneToOne: false
            referencedRelation: "suppliers"
            referencedColumns: ["id"]
          },
        ]
      }
      supplier_allocations: {
        Row: {
          cancelled_at: string | null
          confirmed_at: string | null
          cost_price_snapshot: number | null
          fulfilled_at: string | null
          fulfilled_by: string | null
          id: string
          link_id: string | null
          order_id: string
          order_item_id: string
          quantity: number
          release_reason: string | null
          released_at: string | null
          reserved_at: string
          status: string
          supplier_id: string
          supplier_product_id: string
          unit_price: number | null
          updated_at: string
          variant_id: string | null
        }
        ComputedFields: never
        Insert: {
          cancelled_at?: string | null
          confirmed_at?: string | null
          cost_price_snapshot?: number | null
          fulfilled_at?: string | null
          fulfilled_by?: string | null
          id?: string
          link_id?: string | null
          order_id: string
          order_item_id: string
          quantity: number
          release_reason?: string | null
          released_at?: string | null
          reserved_at?: string
          status?: string
          supplier_id: string
          supplier_product_id: string
          unit_price?: number | null
          updated_at?: string
          variant_id?: string | null
        }
        Update: {
          cancelled_at?: string | null
          confirmed_at?: string | null
          cost_price_snapshot?: number | null
          fulfilled_at?: string | null
          fulfilled_by?: string | null
          id?: string
          link_id?: string | null
          order_id?: string
          order_item_id?: string
          quantity?: number
          release_reason?: string | null
          released_at?: string | null
          reserved_at?: string
          status?: string
          supplier_id?: string
          supplier_product_id?: string
          unit_price?: number | null
          updated_at?: string
          variant_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "supplier_allocations_link_id_fkey"
            columns: ["link_id"]
            isOneToOne: false
            referencedRelation: "supplier_product_links"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "supplier_allocations_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "supplier_allocations_order_item_id_fkey"
            columns: ["order_item_id"]
            isOneToOne: true
            referencedRelation: "order_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "supplier_allocations_supplier_id_fkey"
            columns: ["supplier_id"]
            isOneToOne: false
            referencedRelation: "suppliers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "supplier_allocations_supplier_product_id_fkey"
            columns: ["supplier_product_id"]
            isOneToOne: false
            referencedRelation: "supplier_products"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "supplier_allocations_variant_id_fkey"
            columns: ["variant_id"]
            isOneToOne: false
            referencedRelation: "product_variants"
            referencedColumns: ["id"]
          },
        ]
      }
      supplier_product_links: {
        Row: {
          confirmed_at: string
          confirmed_by: string | null
          created_at: string
          id: string
          max_units: number | null
          removed_at: string | null
          removed_by: string | null
          selling_enabled: boolean
          supplier_id: string
          supplier_product_id: string
          updated_at: string
          variant_id: string
        }
        ComputedFields: never
        Insert: {
          confirmed_at?: string
          confirmed_by?: string | null
          created_at?: string
          id?: string
          max_units?: number | null
          removed_at?: string | null
          removed_by?: string | null
          selling_enabled?: boolean
          supplier_id: string
          supplier_product_id: string
          updated_at?: string
          variant_id: string
        }
        Update: {
          confirmed_at?: string
          confirmed_by?: string | null
          created_at?: string
          id?: string
          max_units?: number | null
          removed_at?: string | null
          removed_by?: string | null
          selling_enabled?: boolean
          supplier_id?: string
          supplier_product_id?: string
          updated_at?: string
          variant_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "supplier_product_links_supplier_id_fkey"
            columns: ["supplier_id"]
            isOneToOne: false
            referencedRelation: "suppliers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "supplier_product_links_supplier_product_id_fkey"
            columns: ["supplier_product_id"]
            isOneToOne: false
            referencedRelation: "supplier_products"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "supplier_product_links_variant_id_fkey"
            columns: ["variant_id"]
            isOneToOne: false
            referencedRelation: "product_variants"
            referencedColumns: ["id"]
          },
        ]
      }
      supplier_products: {
        Row: {
          brand: string | null
          category_group: string | null
          cost_price: number | null
          created_at: string
          external_id: string
          first_seen_at: string
          gender: string | null
          id: string
          image_url: string | null
          is_listed: boolean
          last_changed_at: string | null
          last_seen_at: string
          last_seen_run_id: string | null
          missing_runs: number
          name: string
          presentation: string | null
          release_year: number | null
          reported_qty: number
          size_ml: number | null
          supplier_id: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          brand?: string | null
          category_group?: string | null
          cost_price?: number | null
          created_at?: string
          external_id: string
          first_seen_at?: string
          gender?: string | null
          id?: string
          image_url?: string | null
          is_listed?: boolean
          last_changed_at?: string | null
          last_seen_at?: string
          last_seen_run_id?: string | null
          missing_runs?: number
          name: string
          presentation?: string | null
          release_year?: number | null
          reported_qty?: number
          size_ml?: number | null
          supplier_id: string
          updated_at?: string
        }
        Update: {
          brand?: string | null
          category_group?: string | null
          cost_price?: number | null
          created_at?: string
          external_id?: string
          first_seen_at?: string
          gender?: string | null
          id?: string
          image_url?: string | null
          is_listed?: boolean
          last_changed_at?: string | null
          last_seen_at?: string
          last_seen_run_id?: string | null
          missing_runs?: number
          name?: string
          presentation?: string | null
          release_year?: number | null
          reported_qty?: number
          size_ml?: number | null
          supplier_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "supplier_products_supplier_id_fkey"
            columns: ["supplier_id"]
            isOneToOne: false
            referencedRelation: "suppliers"
            referencedColumns: ["id"]
          },
        ]
      }
      supplier_sessions: {
        Row: {
          cookie_ciphertext: string
          created_at: string
          expires_hint_at: string | null
          last_used_at: string
          supplier_id: string
        }
        ComputedFields: never
        Insert: {
          cookie_ciphertext: string
          created_at?: string
          expires_hint_at?: string | null
          last_used_at?: string
          supplier_id: string
        }
        Update: {
          cookie_ciphertext?: string
          created_at?: string
          expires_hint_at?: string | null
          last_used_at?: string
          supplier_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "supplier_sessions_supplier_id_fkey"
            columns: ["supplier_id"]
            isOneToOne: true
            referencedRelation: "suppliers"
            referencedColumns: ["id"]
          },
        ]
      }
      supplier_stock_changes: {
        Row: {
          change_type: string
          created_at: string
          id: number
          new_cost: number | null
          new_qty: number | null
          old_cost: number | null
          old_qty: number | null
          run_id: string
          supplier_product_id: string
        }
        ComputedFields: never
        Insert: {
          change_type: string
          created_at?: string
          id?: number
          new_cost?: number | null
          new_qty?: number | null
          old_cost?: number | null
          old_qty?: number | null
          run_id: string
          supplier_product_id: string
        }
        Update: {
          change_type?: string
          created_at?: string
          id?: number
          new_cost?: number | null
          new_qty?: number | null
          old_cost?: number | null
          old_qty?: number | null
          run_id?: string
          supplier_product_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "supplier_stock_changes_run_id_fkey"
            columns: ["run_id"]
            isOneToOne: false
            referencedRelation: "supplier_sync_runs"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "supplier_stock_changes_supplier_product_id_fkey"
            columns: ["supplier_product_id"]
            isOneToOne: false
            referencedRelation: "supplier_products"
            referencedColumns: ["id"]
          },
        ]
      }
      supplier_sync_runs: {
        Row: {
          applied: boolean
          duplicate_ids: number | null
          duration_ms: number | null
          error_code: string | null
          error_message: string | null
          finished_at: string | null
          http_status: number | null
          id: string
          lease_expires_at: string
          mapped_affected: number | null
          parser_version: string | null
          products_added: number | null
          products_changed: number | null
          products_missing: number | null
          products_relisted: number | null
          quarantine_reasons: NonNullable<Json>
          rows_found: number | null
          rows_invalid: number | null
          rows_valid: number | null
          snapshot_sha256: string | null
          started_at: string
          status: string
          summary: NonNullable<Json>
          supplier_id: string
          trigger: string
          triggered_by: string | null
          warnings: NonNullable<Json>
        }
        ComputedFields: never
        Insert: {
          applied?: boolean
          duplicate_ids?: number | null
          duration_ms?: number | null
          error_code?: string | null
          error_message?: string | null
          finished_at?: string | null
          http_status?: number | null
          id?: string
          lease_expires_at: string
          mapped_affected?: number | null
          parser_version?: string | null
          products_added?: number | null
          products_changed?: number | null
          products_missing?: number | null
          products_relisted?: number | null
          quarantine_reasons?: NonNullable<Json>
          rows_found?: number | null
          rows_invalid?: number | null
          rows_valid?: number | null
          snapshot_sha256?: string | null
          started_at?: string
          status?: string
          summary?: NonNullable<Json>
          supplier_id: string
          trigger: string
          triggered_by?: string | null
          warnings?: NonNullable<Json>
        }
        Update: {
          applied?: boolean
          duplicate_ids?: number | null
          duration_ms?: number | null
          error_code?: string | null
          error_message?: string | null
          finished_at?: string | null
          http_status?: number | null
          id?: string
          lease_expires_at?: string
          mapped_affected?: number | null
          parser_version?: string | null
          products_added?: number | null
          products_changed?: number | null
          products_missing?: number | null
          products_relisted?: number | null
          quarantine_reasons?: NonNullable<Json>
          rows_found?: number | null
          rows_invalid?: number | null
          rows_valid?: number | null
          snapshot_sha256?: string | null
          started_at?: string
          status?: string
          summary?: NonNullable<Json>
          supplier_id?: string
          trigger?: string
          triggered_by?: string | null
          warnings?: NonNullable<Json>
        }
        Relationships: [
          {
            foreignKeyName: "supplier_sync_runs_supplier_id_fkey"
            columns: ["supplier_id"]
            isOneToOne: false
            referencedRelation: "suppliers"
            referencedColumns: ["id"]
          },
        ]
      }
      supplier_sync_snapshots: {
        Row: {
          created_at: string
          item_count: number
          items: NonNullable<Json>
          run_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          item_count: number
          items: NonNullable<Json>
          run_id: string
        }
        Update: {
          created_at?: string
          item_count?: number
          items?: NonNullable<Json>
          run_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "supplier_sync_snapshots_run_id_fkey"
            columns: ["run_id"]
            isOneToOne: true
            referencedRelation: "supplier_sync_runs"
            referencedColumns: ["id"]
          },
        ]
      }
      suppliers: {
        Row: {
          auth_failure_count: number
          checkout_refresh_minutes: number
          code: string
          consecutive_failures: number
          created_at: string
          delivery_note: string | null
          id: string
          is_enabled: boolean
          last_attempt_at: string | null
          last_error_code: string | null
          last_manual_attempt_at: string | null
          last_run_status: string | null
          last_success_at: string | null
          last_success_fetched_at: string | null
          last_success_row_count: number | null
          last_success_run_id: string | null
          max_auth_failures: number
          max_catalog_drop_pct: number
          max_catalog_growth_pct: number
          max_invalid_row_pct: number
          max_mapped_zeroed_pct: number
          max_reported_qty: number
          max_snapshot_age_minutes: number
          max_units_per_product: number
          max_zero_share_increase_pts: number
          min_catalog_rows: number
          min_margin_pct: number | null
          name: string
          purchasing_enabled: boolean
          safety_buffer_units: number
          shadow_mode: boolean
          sync_enabled: boolean
          sync_interval_minutes: number
          sync_paused_at: string | null
          sync_paused_reason: string | null
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          auth_failure_count?: number
          checkout_refresh_minutes?: number
          code: string
          consecutive_failures?: number
          created_at?: string
          delivery_note?: string | null
          id?: string
          is_enabled?: boolean
          last_attempt_at?: string | null
          last_error_code?: string | null
          last_manual_attempt_at?: string | null
          last_run_status?: string | null
          last_success_at?: string | null
          last_success_fetched_at?: string | null
          last_success_row_count?: number | null
          last_success_run_id?: string | null
          max_auth_failures?: number
          max_catalog_drop_pct?: number
          max_catalog_growth_pct?: number
          max_invalid_row_pct?: number
          max_mapped_zeroed_pct?: number
          max_reported_qty?: number
          max_snapshot_age_minutes?: number
          max_units_per_product?: number
          max_zero_share_increase_pts?: number
          min_catalog_rows?: number
          min_margin_pct?: number | null
          name: string
          purchasing_enabled?: boolean
          safety_buffer_units?: number
          shadow_mode?: boolean
          sync_enabled?: boolean
          sync_interval_minutes?: number
          sync_paused_at?: string | null
          sync_paused_reason?: string | null
          updated_at?: string
        }
        Update: {
          auth_failure_count?: number
          checkout_refresh_minutes?: number
          code?: string
          consecutive_failures?: number
          created_at?: string
          delivery_note?: string | null
          id?: string
          is_enabled?: boolean
          last_attempt_at?: string | null
          last_error_code?: string | null
          last_manual_attempt_at?: string | null
          last_run_status?: string | null
          last_success_at?: string | null
          last_success_fetched_at?: string | null
          last_success_row_count?: number | null
          last_success_run_id?: string | null
          max_auth_failures?: number
          max_catalog_drop_pct?: number
          max_catalog_growth_pct?: number
          max_invalid_row_pct?: number
          max_mapped_zeroed_pct?: number
          max_reported_qty?: number
          max_snapshot_age_minutes?: number
          max_units_per_product?: number
          max_zero_share_increase_pts?: number
          min_catalog_rows?: number
          min_margin_pct?: number | null
          name?: string
          purchasing_enabled?: boolean
          safety_buffer_units?: number
          shadow_mode?: boolean
          sync_enabled?: boolean
          sync_interval_minutes?: number
          sync_paused_at?: string | null
          sync_paused_reason?: string | null
          updated_at?: string
        }
        Relationships: []
      }
      user_coupons: {
        Row: {
          claimed_at: string | null
          coupon_code: string
          coupon_description: string | null
          coupon_id: string
          coupon_name: string
          created_at: string
          discount_type: string
          discount_value: number
          expires_at: string | null
          id: string
          issue_source: string
          level_required: number
          max_discount_amount: number | null
          min_order_subtotal: number
          payment_confirmed_at: string | null
          status: string
          unlocked_at: string
          updated_at: string
          used_at: string | null
          used_order_id: string | null
          user_id: string
        }
        ComputedFields: never
        Insert: {
          claimed_at?: string | null
          coupon_code: string
          coupon_description?: string | null
          coupon_id: string
          coupon_name: string
          created_at?: string
          discount_type: string
          discount_value: number
          expires_at?: string | null
          id?: string
          issue_source?: string
          level_required: number
          max_discount_amount?: number | null
          min_order_subtotal: number
          payment_confirmed_at?: string | null
          status?: string
          unlocked_at?: string
          updated_at?: string
          used_at?: string | null
          used_order_id?: string | null
          user_id: string
        }
        Update: {
          claimed_at?: string | null
          coupon_code?: string
          coupon_description?: string | null
          coupon_id?: string
          coupon_name?: string
          created_at?: string
          discount_type?: string
          discount_value?: number
          expires_at?: string | null
          id?: string
          issue_source?: string
          level_required?: number
          max_discount_amount?: number | null
          min_order_subtotal?: number
          payment_confirmed_at?: string | null
          status?: string
          unlocked_at?: string
          updated_at?: string
          used_at?: string | null
          used_order_id?: string | null
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "user_coupons_coupon_id_fkey"
            columns: ["coupon_id"]
            isOneToOne: false
            referencedRelation: "coupons"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "user_coupons_used_order_id_fkey"
            columns: ["used_order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "user_coupons_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      wholesale_profiles: {
        Row: {
          application_status: string
          business_activity: string | null
          company_name: string
          created_at: string
          tax_id: string
          updated_at: string
          user_id: string
          website: string | null
        }
        ComputedFields: never
        Insert: {
          application_status?: string
          business_activity?: string | null
          company_name: string
          created_at?: string
          tax_id: string
          updated_at?: string
          user_id: string
          website?: string | null
        }
        Update: {
          application_status?: string
          business_activity?: string | null
          company_name?: string
          created_at?: string
          tax_id?: string
          updated_at?: string
          user_id?: string
          website?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "wholesale_profiles_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: true
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      accept_friend_request: { Args: { p_request_id: string }; Returns: string }
      admin_adjust_customer_xp: {
        Args: { p_delta: number; p_reason?: string; p_user_id: string }
        Returns: Json
      }
      admin_append_giveaway_import_records: {
        Args: { p_batch_id: string; p_records: Json }
        Returns: Json
      }
      admin_apply_giveaway_import: {
        Args: { p_batch_id: string; p_expected_base_batch_id: string }
        Returns: Json
      }
      admin_begin_email_confirmation: {
        Args: { p_email: string; p_user_id: string }
        Returns: number
      }
      admin_begin_email_correction: {
        Args: { p_current_email: string; p_new_email: string; p_user_id: string }
        Returns: number
      }
      admin_begin_verification_resend: {
        Args: { p_email: string; p_user_id: string }
        Returns: number
      }
      admin_cancel_giveaway_import: {
        Args: { p_batch_id: string }
        Returns: Json
      }
      admin_clear_supplier_session: {
        Args: { p_supplier_id: string }
        Returns: boolean
      }
      admin_confirm_giveaway_winner: {
        Args: { p_draw_id: string; p_note?: string }
        Returns: Json
      }
      admin_confirm_supplier_mapping: {
        Args: {
          p_allow_unknown_size?: boolean
          p_max_units?: number
          p_supplier_product_id: string
          p_variant_id: string
        }
        Returns: string
      }
      admin_create_coupon_reward: {
        Args: {
          p_description: string
          p_discount_type: string
          p_discount_value: number
          p_is_active?: boolean
          p_level_number: number
          p_max_discount_amount?: number
          p_min_order_subtotal: number
          p_name: string
          p_valid_days?: number
        }
        Returns: Json
      }
      admin_delete_coupon_reward: {
        Args: { p_coupon_id: string }
        Returns: Json
      }
      admin_execute_giveaway_draw: {
        Args: {
          p_calculation_id: string
          p_expected_entries: number
          p_expected_participants: number
          p_giveaway_id: string
          p_request_id: string
        }
        Returns: Json
      }
      admin_finalize_giveaway_import: {
        Args: { p_batch_id: string }
        Returns: Json
      }
      admin_preview_email_correction: {
        Args: { p_current_email: string; p_new_email: string; p_user_id: string }
        Returns: {
          email_in_use: boolean
          guest_orders_current_email: number
          guest_orders_new_email: number
          owned_orders_to_sync: number
        }[]
      }
      admin_reconcile_auth_audit: {
        Args: { p_user_id: string }
        Returns: number
      }
      admin_find_auth_users_by_email: {
        Args: { p_email: string }
        Returns: {
          unclaimed_guest_orders: number
          user_id: string
        }[]
      }
      admin_finish_auth_operation: {
        Args: {
          p_error?: string
          p_log_id: number
          p_status: string
          p_verification_email?: string
        }
        Returns: number
      }
      admin_finish_email_confirmation: {
        Args: { p_error?: string; p_log_id: number; p_status: string }
        Returns: undefined
      }
      admin_find_customer_by_email: {
        Args: { p_email: string }
        Returns: {
          address_canton: string
          address_district: string
          address_exact: string
          address_province: string
          address_reference: string
          email: string
          full_name: string
          phone: string
          user_id: string
        }[]
      }
      admin_get_giveaway_draw: {
        Args: { p_giveaway_id: string }
        Returns: Json
      }
      admin_get_giveaway_draw_summary: {
        Args: { p_giveaway_id: string }
        Returns: Json
      }
      admin_get_giveaway_participant: {
        Args: { p_participant_id: string }
        Returns: Json
      }
      admin_get_giveaway_participants_overview: {
        Args: { p_giveaway_id: string }
        Returns: Json
      }
      admin_issue_coupon_reward_retroactively: {
        Args: { p_coupon_id: string; p_dry_run?: boolean }
        Returns: Json
      }
      admin_link_order_to_customer: {
        Args: { p_order_id: string; p_user_id: string }
        Returns: Json
      }
      admin_list_giveaway_draw_entries: {
        Args: { p_draw_id: string; p_limit?: number; p_offset?: number }
        Returns: {
          entries: number
          identity_key: string
          ordinal: number
          public_label: string
          source: string
          ticket_from: number
          ticket_to: number
          total_count: number
        }[]
      }
      admin_list_giveaway_participants: {
        Args: {
          p_eligibility?: string
          p_giveaway_id: string
          p_limit?: number
          p_min_entries?: number
          p_offset?: number
          p_reason?: string
          p_search?: string
          p_source?: string
        }
        Returns: {
          base_entries: number
          bonus_entries: number
          email: string
          excluded_at: string
          exclusion_reason: string
          full_name: string
          id: string
          identity_key: string
          ineligible_reason: string
          is_active: boolean
          is_eligible: boolean
          profile_url: string
          rank_level: number
          source: string
          total_count: number
          total_entries: number
          updated_at: string
          user_id: string
          username: string
        }[]
      }
      admin_list_product_variants: {
        Args: { p_limit?: number; p_offset?: number; p_search?: string }
        Returns: {
          brand: string
          categories: Json
          description: string
          image_url: string
          is_active: boolean
          is_on_offer: boolean
          min_wholesale_quantity: number
          name: string
          offer_price: number
          price: number
          product_id: string
          product_type: Database["public"]["Enums"]["product_type"]
          size_ml: number
          sku: string
          stock: number
          total_count: number
          variant_id: string
          wholesale_price: number
        }[]
      }
      admin_list_stock_movements: {
        Args: { p_limit?: number; p_offset?: number; p_search?: string }
        Returns: {
          brand_name: string
          created_at: string
          delta: number
          id: string
          ml_delta: number
          new_ml: number
          new_stock: number
          notes: string
          performed_by_name: string
          previous_ml: number
          previous_stock: number
          product_id: string
          product_name: string
          product_type: Database["public"]["Enums"]["product_type"]
          reason: Database["public"]["Enums"]["stock_movement_reason"]
          size_ml: number
          sku: string
          total_count: number
          variant_id: string
        }[]
      }
      admin_list_unlinked_orders: {
        Args: {
          p_limit?: number
          p_offset?: number
          p_order_status?: string
          p_payment_status?: string
          p_search?: string
        }
        Returns: {
          created_at: string
          customer_email: string
          customer_name: string
          customer_phone: string
          discount: number
          id: string
          order_number: number
          order_status: string
          payment_provider: string
          payment_status: string
          shipping_cost: number
          source: string
          subtotal: number
          total: number
          total_count: number
        }[]
      }
      admin_mark_supplier_allocation_fulfilled: {
        Args: { p_allocation_id: string }
        Returns: boolean
      }
      admin_recalculate_giveaway: {
        Args: { p_giveaway_id: string }
        Returns: Json
      }
      admin_reject_giveaway_candidate: {
        Args: { p_draw_id: string; p_reason: string }
        Returns: Json
      }
      admin_remove_supplier_mapping: {
        Args: { p_link_id: string }
        Returns: boolean
      }
      admin_resume_supplier_sync: {
        Args: { p_supplier_id: string }
        Returns: boolean
      }
      admin_save_giveaway: {
        Args: {
          p_expected_updated_at: string
          p_giveaway_id: string
          p_payload: Json
        }
        Returns: Json
      }
      admin_search_customers: {
        Args: { p_limit?: number; p_query: string }
        Returns: {
          address_canton: string
          address_district: string
          address_exact: string
          address_province: string
          address_reference: string
          email: string
          full_name: string
          phone: string
          user_id: string
        }[]
      }
      admin_set_combo_items: {
        Args: { p_combo_product_id: string; p_source_product_ids: string[] }
        Returns: Json
      }
      admin_set_coupon_reward_active: {
        Args: { p_coupon_id: string; p_is_active: boolean }
        Returns: Json
      }
      admin_set_customer_public_profile: {
        Args: {
          p_expected_is_public: boolean
          p_expected_username: string
          p_is_public: boolean
          p_user_id: string
          p_username: string
        }
        Returns: Json
      }
      admin_set_giveaway_participant_exclusion: {
        Args: {
          p_excluded: boolean
          p_participant_id: string
          p_reason: string
        }
        Returns: Json
      }
      admin_set_giveaway_result_published: {
        Args: { p_giveaway_id: string; p_published: boolean }
        Returns: Json
      }
      admin_set_giveaway_status: {
        Args: {
          p_action: string
          p_giveaway_id: string
          p_publish_at?: string
          p_reason?: string
        }
        Returns: Json
      }
      admin_stage_giveaway_import: {
        Args: {
          p_expected_records: number
          p_failure_reason?: string
          p_giveaway_id: string
          p_platform: string
          p_request_id: string
          p_summary: Json
        }
        Returns: Json
      }
      admin_supplier_session_status: {
        Args: { p_supplier_id: string }
        Returns: Json
      }
      admin_update_coupon_reward: {
        Args: {
          p_coupon_id: string
          p_description: string
          p_discount_value: number
          p_expected_updated_at?: string
          p_max_discount_amount?: number
          p_min_order_subtotal: number
          p_name: string
          p_valid_days?: number
        }
        Returns: Json
      }
      admin_update_level_thresholds: {
        Args: { p_expected_updated_at?: string; p_thresholds: Json }
        Returns: Json
      }
      admin_update_supplier_mapping: {
        Args: {
          p_clear_max_units?: boolean
          p_link_id: string
          p_max_units?: number
          p_selling_enabled: boolean
        }
        Returns: boolean
      }
      admin_update_supplier_settings: {
        Args: { p_settings: Json; p_supplier_id: string }
        Returns: Json
      }
      advance_order_status: {
        Args: { p_new_status: string; p_order_id: string }
        Returns: Json
      }
      analytics_best_sellers: {
        Args: { p_limit?: number; p_since?: string }
        Returns: {
          brand_name: string
          product_name: string
          product_type: Database["public"]["Enums"]["product_type"]
          size_ml: number
          sku: string
          total_revenue: number
          total_units: number
          variant_id: string
        }[]
      }
      analytics_countable_orders: {
        Args: { p_from: string; p_to: string }
        Returns: {
          billing_company_name: string | null
          billing_tax_id: string | null
          created_at: string
          created_by_admin_id: string | null
          customer_email: string | null
          customer_name: string
          customer_phone: string
          discount: number
          id: string
          is_wholesale_order: boolean
          notes: string | null
          order_number: number
          order_status: Database["public"]["Enums"]["order_status"]
          paid_at: string | null
          payment_provider: string | null
          payment_reference: string | null
          payment_status: Database["public"]["Enums"]["payment_status"]
          shipping_address: string
          shipping_canton: string
          shipping_cost: number
          shipping_district: string
          shipping_method: string | null
          shipping_province: string
          shipping_reference: string | null
          source: string
          subtotal: number
          tax: number
          total: number
          updated_at: string
          user_coupon_id: string | null
          user_id: string | null
        }[]
        SetofOptions: {
          from: "*"
          to: "orders"
          isOneToOne: false
          isSetofReturn: true
        }
      }
      analytics_low_stock: {
        Args: { p_threshold?: number }
        Returns: {
          product_name: string
          product_type: Database["public"]["Enums"]["product_type"]
          size_ml: number
          sku: string
          stock: number
          variant_id: string
        }[]
      }
      analytics_revenue_summary: {
        Args: { p_since?: string }
        Returns: {
          avg_order_value: number
          gross_revenue: number
          total_orders: number
          total_units: number
        }[]
      }
      analytics_sales_best_sellers: {
        Args: { p_from?: string; p_limit?: number; p_to?: string }
        Returns: {
          brand_name: string
          product_name: string
          product_type: Database["public"]["Enums"]["product_type"]
          size_ml: number
          sku: string
          total_revenue: number
          total_units: number
          variant_id: string
        }[]
      }
      analytics_sales_summary: {
        Args: { p_from?: string; p_to?: string }
        Returns: {
          avg_order_value: number
          gross_revenue: number
          total_orders: number
          total_units: number
        }[]
      }
      apply_onvo_payment_failed: {
        Args: {
          p_intent_id: string
          p_order_id: string
          p_terminal: boolean
          p_webhook_id: string
        }
        Returns: Json
      }
      apply_onvo_payment_succeeded: {
        Args: {
          p_amount: number
          p_currency: string
          p_intent_id: string
          p_order_id: string
          p_webhook_id: string
        }
        Returns: Json
      }
      apply_order_coupon: {
        Args: { p_order_id: string; p_user_coupon_id: string }
        Returns: Json
      }
      apply_supplier_snapshot: {
        Args: { p_items: Json; p_meta?: Json; p_run_id: string }
        Returns: Json
      }
      assign_unlocked_level_coupons: {
        Args: Record<PropertyKey, never>
        Returns: Json
      }
      backfill_admin_order_links: {
        Args: Record<PropertyKey, never>
        Returns: {
          orders_linked: number
          user_id: string
        }[]
      }
      backfill_guest_order_xp: {
        Args: Record<PropertyKey, never>
        Returns: {
          orders_granted: number
          user_id: string
        }[]
      }
      backfill_level_coupons: {
        Args: Record<PropertyKey, never>
        Returns: number
      }
      begin_supplier_sync: {
        Args: { p_actor?: string; p_supplier_code: string; p_trigger: string }
        Returns: Json
      }
      calculate_shipping_cost: {
        Args: { p_canton_code: string; p_subtotal: number }
        Returns: Json
      }
      cancel_friend_request: {
        Args: { p_request_id: string }
        Returns: undefined
      }
      claim_avatar_upload_slot: {
        Args: Record<PropertyKey, never>
        Returns: {
          allowed: boolean
          retry_after_seconds: number
        }[]
      }
      claim_guest_orders: {
        Args: { p_email: string; p_user_id: string }
        Returns: number
      }
      claim_order_notification: {
        Args: { p_order_id: string; p_type: string }
        Returns: string
      }
      claim_supplier_alert: {
        Args: {
          p_alert_type: string
          p_detail: string
          p_supplier_id: string
          p_throttle_minutes?: number
        }
        Returns: boolean
      }
      claim_user_coupon: { Args: { p_user_coupon_id: string }; Returns: Json }
      claim_webhook_event: {
        Args: {
          p_event_id: string
          p_event_type: string
          p_lease_seconds?: number
          p_payload_hash?: string
          p_payment_intent_id?: string
          p_provider: string
        }
        Returns: Json
      }
      complete_webhook_event: {
        Args: {
          p_error?: string
          p_id: string
          p_outcome?: string
          p_status: string
        }
        Returns: boolean
      }
      create_new_product: {
        Args: {
          p_brand_id: string
          p_category_ids: string[]
          p_concentration: string
          p_description: string
          p_gender: string
          p_image_url: string
          p_is_on_offer: boolean
          p_name: string
          p_notes_base: string
          p_notes_middle: string
          p_notes_top: string
          p_offer_price?: number
          p_price: number
          p_product_type: Database["public"]["Enums"]["product_type"]
          p_size_ml: number
          p_sku: string
          p_stock: number
        }
        Returns: Json
      }
      decrease_combo_pools: {
        Args: { p_order_id: string; p_quantity: number; p_variant_id: string }
        Returns: undefined
      }
      decrease_decant_pool: {
        Args: { p_ml: number; p_order_id: string; p_product_id: string }
        Returns: undefined
      }
      decrease_variant_stock: {
        Args: { p_order_id: string; p_quantity: number; p_variant_id: string }
        Returns: undefined
      }
      deny_order_admin: {
        Args: { p_order_id: string; p_reason: string }
        Returns: Json
      }
      expire_user_coupons: { Args: Record<PropertyKey, never>; Returns: number }
      finalize_order_notification: {
        Args: {
          p_error_message?: string
          p_id: string
          p_provider_message_id?: string
          p_status: string
        }
        Returns: undefined
      }
      finish_supplier_sync: {
        Args: { p_details?: Json; p_run_id: string; p_status: string }
        Returns: Json
      }
      get_combo_components: {
        Args: { p_combo_product_ids: string[] }
        Returns: {
          brand_name: string
          combo_product_id: string
          decant_stock_ml: number
          is_listed: boolean
          name: string
          position: number
          slug: string
          source_product_id: string
        }[]
      }
      get_friend_profile: {
        Args: { p_friend_user_id: string }
        Returns: {
          avatar_url: string
          experience_points: number
          full_name: string
          user_id: string
          username: string
        }[]
      }
      get_friend_purchased_products: {
        Args: { p_friend_user_id: string }
        Returns: {
          brand_name: string
          image_url: string
          product_id: string
          product_name: string
          product_slug: string
        }[]
      }
      get_friends: {
        Args: Record<PropertyKey, never>
        Returns: {
          avatar_url: string
          experience_points: number
          friend_user_id: string
          friends_since: string
          friendship_id: string
          full_name: string
          last_purchased_brand: string
          last_purchased_product: string
          username: string
        }[]
      }
      get_public_giveaway: { Args: { p_slug: string }; Returns: Json }
      get_public_giveaways: { Args: { p_active_only?: boolean }; Returns: Json }
      get_ranking_top: {
        Args: { p_limit?: number }
        Returns: {
          experience_points: number
          rank_position: number
          username: string
        }[]
      }
      get_received_friend_requests: {
        Args: Record<PropertyKey, never>
        Returns: {
          avatar_url: string
          experience_points: number
          request_id: string
          requested_at: string
          user_id: string
          username: string
        }[]
      }
      get_sent_friend_requests: {
        Args: Record<PropertyKey, never>
        Returns: {
          avatar_url: string
          request_id: string
          requested_at: string
          user_id: string
          username: string
        }[]
      }
      get_supplier_offers: {
        Args: { p_variant_ids: string[] }
        Returns: {
          delivery_note: string
          sellable_units: number
          supplier_state: string
          variant_id: string
        }[]
      }
      giveaway_active_batch: {
        Args: { p_giveaway_id: string; p_platform: string }
        Returns: string
      }
      giveaway_assert_imports_open: {
        Args: {
          p_g: Omit<
            Database["public"]["Tables"]["giveaways"]["Row"],
            Database["public"]["Tables"]["giveaways"]["ComputedFields"]
          >
        }
        Returns: undefined
      }
      giveaway_batch_summary: {
        Args: {
          p_batch: Omit<
            Database["public"]["Tables"]["giveaway_import_batches"]["Row"],
            Database["public"]["Tables"]["giveaway_import_batches"]["ComputedFields"]
          >
        }
        Returns: Json
      }
      giveaway_compute_result: {
        Args: { p_giveaway_id: string }
        Returns: string
      }
      giveaway_draw_result: {
        Args: {
          p_draw: Omit<
            Database["public"]["Tables"]["giveaway_draws"]["Row"],
            Database["public"]["Tables"]["giveaway_draws"]["ComputedFields"]
          >
          p_replayed: boolean
        }
        Returns: Json
      }
      giveaway_effective_status: {
        Args: {
          p_ends_at: string
          p_now: string
          p_starts_at: string
          p_status: string
        }
        Returns: string
      }
      giveaway_engine_config: { Args: { p_giveaway_id: string }; Returns: Json }
      giveaway_has_draw: { Args: { p_giveaway_id: string }; Returns: boolean }
      giveaway_is_public: {
        Args: { p_now: string; p_published_at: string; p_status: string }
        Returns: boolean
      }
      giveaway_public_card: {
        Args: {
          p_g: Omit<
            Database["public"]["Tables"]["giveaways"]["Row"],
            Database["public"]["Tables"]["giveaways"]["ComputedFields"]
          >
          p_now: string
        }
        Returns: Json
      }
      giveaway_public_label: {
        Args: {
          p_participant: Omit<
            Database["public"]["Tables"]["giveaway_participants"]["Row"],
            Database["public"]["Tables"]["giveaway_participants"]["ComputedFields"]
          >
        }
        Returns: string
      }
      giveaway_redraw_pool: {
        Args: { p_giveaway_id: string }
        Returns: {
          entries: number
          identity_key: string
          participant_id: string
          public_label: string
          source: string
        }[]
      }
      giveaway_ticket_from_bytes: {
        Args: { p_bytes: string; p_total: number }
        Returns: number
      }
      giveaway_valid_image_url: { Args: { p_url: string }; Returns: boolean }
      grant_level_coupons: { Args: { p_user_id: string }; Returns: number }
      grant_order_xp: { Args: { p_order_id: string }; Returns: Json }
      increase_decant_pool: {
        Args: {
          p_ml: number
          p_order_id: string
          p_product_id: string
          p_reason: Database["public"]["Enums"]["stock_movement_reason"]
        }
        Returns: undefined
      }
      is_admin: { Args: Record<PropertyKey, never>; Returns: boolean }
      loyalty_assert_reward_terms: {
        Args: {
          p_description: string
          p_discount_type: string
          p_discount_value: number
          p_max_discount_amount: number
          p_min_order_subtotal: number
          p_name: string
          p_valid_days: number
        }
        Returns: undefined
      }
      loyalty_reward_json: { Args: { p_coupon_id: string }; Returns: Json }
      mark_order_paid:
        | { Args: { p_order_id: string }; Returns: Json }
        | {
            Args: { p_note?: string; p_order_id: string; p_reference?: string }
            Returns: Json
          }
      place_admin_order: { Args: { p_payload: Json }; Returns: Json }
      place_order: { Args: { p_payload: Json }; Returns: Json }
      reconcile_profile_order_xp: {
        Args: { p_user_id: string }
        Returns: number
      }
      redeem_user_coupon_for_order: {
        Args: {
          p_order_id: string
          p_owner_id: string
          p_user_coupon_id: string
        }
        Returns: Json
      }
      register_bulk_stock: { Args: { p_payload: Json }; Returns: Json }
      reject_friend_request: {
        Args: { p_request_id: string }
        Returns: undefined
      }
      release_order_coupon: { Args: { p_order_id: string }; Returns: boolean }
      release_supplier_allocations: {
        Args: { p_order_id: string; p_reason: string }
        Returns: number
      }
      remove_friend: { Args: { p_friend_user_id: string }; Returns: boolean }
      reserve_supplier_units: {
        Args: {
          p_order_id: string
          p_order_item_id: string
          p_quantity: number
          p_unit_price: number
          p_variant_id: string
        }
        Returns: string
      }
      resolve_onvo_intent_order: {
        Args: { p_intent_id: string; p_order_hint: string }
        Returns: Json
      }
      resolve_supplier_alerts: {
        Args: { p_supplier_id: string; p_types?: string[] }
        Returns: string[]
      }
      restore_variant_stock: { Args: { p_order_id: string }; Returns: Json }
      review_wholesale_application: {
        Args: { p_decision: string; p_user_id: string }
        Returns: Json
      }
      search_products: {
        Args: { p_limit?: number; p_offset?: number; p_query: string }
        Returns: {
          brand_name: string
          id: string
          name: string
          similarity: number
          slug: string
        }[]
      }
      search_public_users: {
        Args: { p_limit?: number; p_offset?: number; p_query: string }
        Returns: {
          avatar_url: string
          relationship_status: string
          user_id: string
          username: string
        }[]
      }
      send_friend_request: {
        Args: { p_target_user_id: string }
        Returns: string
      }
      set_social_profile_visibility: {
        Args: { p_is_public: boolean }
        Returns: undefined
      }
      show_limit: { Args: Record<PropertyKey, never>; Returns: number }
      show_trgm: { Args: { "": string }; Returns: string[] }
      social_are_friends: {
        Args: { p_user_a: string; p_user_b: string }
        Returns: boolean
      }
      supplier_checkout_refresh_targets: {
        Args: { p_items: Json }
        Returns: {
          supplier_code: string
        }[]
      }
      supplier_lock_key: { Args: { p_supplier_id: string }; Returns: number }
      supplier_snapshot_rows: {
        Args: { p_items: Json }
        Returns: {
          brand: string
          category_group: string
          cost_price: number
          external_id: string
          gender: string
          image_url: string
          name: string
          ord: number
          presentation: string
          release_year: number
          reported_qty: number
          size_ml: number
        }[]
      }
      supplier_variant_offer: {
        Args: { p_unit_price?: number; p_variant_id: string }
        Returns: {
          cost_price: number
          delivery_note: string
          link_id: string
          reason: string
          sellable_units: number
          supplier_id: string
          supplier_product_id: string
        }[]
      }
      sweep_abandoned_orders: {
        Args: Record<PropertyKey, never>
        Returns: number
      }
      sync_level_unlocks: { Args: { p_source?: string }; Returns: Json }
      transform_to_decant: {
        Args: {
          p_notes?: string
          p_quantity: number
          p_source_variant_id: string
        }
        Returns: Json
      }
      unaccent: { Args: { "": string }; Returns: string }
      unlock_reached_levels: {
        Args: { p_source: string; p_user_id: string }
        Returns: number
      }
    }
    Enums: {
      order_status: "pending" | "received" | "shipped" | "denied"
      payment_status: "pending" | "paid" | "failed" | "refunded"
      product_type: "full_size" | "decant" | "set" | "decant_combo"
      stock_movement_reason:
        | "manual_adjustment"
        | "order_placed"
        | "order_cancelled"
        | "restock"
        | "correction"
        | "return"
        | "transformed_to_decant"
      user_role: "customer" | "admin" | "wholesale"
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  public: {
    Enums: {
      order_status: ["pending", "received", "shipped", "denied"],
      payment_status: ["pending", "paid", "failed", "refunded"],
      product_type: ["full_size", "decant", "set", "decant_combo"],
      stock_movement_reason: [
        "manual_adjustment",
        "order_placed",
        "order_cancelled",
        "restock",
        "correction",
        "return",
        "transformed_to_decant",
      ],
      user_role: ["customer", "admin", "wholesale"],
    },
  },
} as const
