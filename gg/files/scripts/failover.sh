#!/bin/sh

# Node failover watchdog.
#
# Watches outbound selector groups through the sing-box API service
# (services[type=api] in the running profile) using the `sing-box api` client.
# When the member currently selected in a selector stops passing its URL test
# while another member passes it, the selection is switched to the first
# working member and the original member is remembered. As soon as the
# original member passes its URL test again, the selection is switched back.
# Direct-like members have no URL test and are never switched.

. "$IPKG_INSTROOT/etc/gg/scripts/include.sh"
. "$IPKG_INSTROOT/lib/functions.sh"

RUN_CONFIG="$RUN_DIR/config.json"
STATE_FILE="$TEMP_DIR/failover.state"
ORIGIN_FILE="$TEMP_DIR/failover.origin"
GROUPS_FILE="$TEMP_DIR/failover.groups"

api_host=""
api_port=""
api_secret=""
WATCHED=""

api_call() {
	if [ -n "$api_secret" ]; then
		sing-box api --url "http://$api_host:$api_port" --secret "$api_secret" "$@" 2>/dev/null
	else
		sing-box api --url "http://$api_host:$api_port" "$@" 2>/dev/null
	fi
}

append_group() {
	WATCHED="${WATCHED}$1
"
}

# Reads the API service endpoint from the profile that is currently running.
read_api() {
	api_host=""
	api_port=""
	api_secret=""

	local info
	info=$(ucode -e "
import { readfile } from 'fs';
let d = json(readfile('$RUN_CONFIG')) ?? {};
for (let s in d.services ?? [])
	if (s.type == 'api')
		print(s.listen ?? '', '\n', s.listen_port ?? '', '\n', s.secret ?? '', '\n');
" 2>/dev/null)
	[ -n "$info" ] || return 0

	local listen
	listen=$(printf '%s\n' "$info" | sed -n '1p')
	api_port=$(printf '%s\n' "$info" | sed -n '2p')
	api_secret=$(printf '%s\n' "$info" | sed -n '3p')

	case "$listen" in
		''|'::'|'0.0.0.0'|'[::]') api_host="127.0.0.1" ;;
		*) api_host="$listen" ;;
	esac
	[ -n "$api_port" ]
}

has_delay() {
	case "$1" in
		[0-9]*) return 0 ;;
	esac
	return 1
}

non_node_type() {
	case "$1" in
		direct|block|dns) return 0 ;;
	esac
	return 1
}

# Rollback records: group<TAB>origin<TAB>fallback, one line per group.

get_record() {
	# $1 = group, $2 = field number (2 = origin, 3 = fallback)
	[ -f "$ORIGIN_FILE" ] || return 1
	local row
	row=$(awk -F'\t' -v g="$1" '$1 == g { print; exit }' "$ORIGIN_FILE")
	[ -n "$row" ] || return 1
	printf '%s\n' "$row" | cut -f "$2"
}

set_record() {
	# $1 = group, $2 = origin, $3 = fallback
	local tmp="$ORIGIN_FILE.tmp"
	if [ -f "$ORIGIN_FILE" ]; then
		awk -F'\t' -v g="$1" '$1 != g' "$ORIGIN_FILE" > "$tmp"
	else
		: > "$tmp"
	fi
	printf '%s\t%s\t%s\n' "$1" "$2" "$3" >> "$tmp"
	mv "$tmp" "$ORIGIN_FILE"
}

clear_record() {
	[ -f "$ORIGIN_FILE" ] || return 0
	local tmp="$ORIGIN_FILE.tmp"
	awk -F'\t' -v g="$1" '$1 != g' "$ORIGIN_FILE" > "$tmp"
	mv "$tmp" "$ORIGIN_FILE"
}

# Checks one selector group. Returns 0 when the group is fine, was switched or
# was rolled back, 1 when the selected member is still unhealthy after the
# check.
check_group() {
	local group="$1" retries="$2" prev="$3"

	local out
	out=$(api_call group show "$group") || return 0
	[ -n "$out" ] || return 0

	local selected
	selected=$(printf '%s\n' "$out" | sed -n 's/^Selected: *//p' | sed -n '1p')
	[ -n "$selected" ] || return 0

	# member rows: tag<TAB>type<TAB>delay
	local rows
	rows=$(printf '%s\n' "$out" | awk -F'\t' 'NR > 3 && NF >= 3')
	[ -n "$rows" ] || return 0

	local origin fallback
	origin=$(get_record "$group" 2) || origin=""
	fallback=$(get_record "$group" 3) || fallback=""

	# A manual selection change cancels the pending rollback.
	if [ -n "$origin" ] && [ "$selected" != "$fallback" ]; then
		clear_record "$group"
		origin=""
		fallback=""
	fi

	# The originally selected member is available again: roll back to it.
	if [ -n "$origin" ]; then
		local origin_row origin_type origin_delay
		origin_row=$(printf '%s\n' "$rows" | awk -F'\t' -v tag="$origin" '$1 == tag { print; exit }')
		if [ -z "$origin_row" ]; then
			# the member no longer exists in this group
			clear_record "$group"
			origin=""
			fallback=""
		else
			origin_type=$(printf '%s\n' "$origin_row" | cut -f 2)
			origin_delay=$(printf '%s\n' "$origin_row" | cut -f 3)
			if ! non_node_type "$origin_type" && has_delay "$origin_delay"; then
				if api_call group select "$group" "$origin" >/dev/null; then
					log "Failover" "$group: $origin is available again, switched back from $selected ($origin_delay)."
					clear_record "$group"
					return 0
				fi
			fi
		fi
	fi

	local sel_row
	sel_row=$(printf '%s\n' "$rows" | awk -F'\t' -v tag="$selected" '$1 == tag { print; exit }')
	[ -n "$sel_row" ] || return 0

	local sel_type sel_delay
	sel_type=$(printf '%s\n' "$sel_row" | cut -f 2)
	sel_delay=$(printf '%s\n' "$sel_row" | cut -f 3)

	# direct-like members have no URL test and cannot fail over
	non_node_type "$sel_type" && return 0
	has_delay "$sel_delay" && return 0

	# require consecutive failures before switching
	if [ "$retries" -gt 1 ] && ! printf '%s\n' "$prev" | grep -Fqx -- "$group"; then
		return 1
	fi

	local candidate
	candidate=$(printf '%s\n' "$rows" | awk -F'\t' -v cur="$selected" '
		$1 != cur && $3 ~ /^[0-9]/ && $2 != "direct" && $2 != "block" && $2 != "dns" { print; exit }')
	if [ -z "$candidate" ]; then
		log "Failover" "$group: $selected is unavailable and no alternative member passed the test."
		return 1
	fi

	local cand_tag cand_delay
	cand_tag=$(printf '%s\n' "$candidate" | cut -f 1)
	cand_delay=$(printf '%s\n' "$candidate" | cut -f 3)

	if api_call group select "$group" "$cand_tag" >/dev/null; then
		if [ -z "$origin" ]; then
			# remember the originally selected member for the rollback
			set_record "$group" "$selected" "$cand_tag"
			log "Failover" "$group: $selected unavailable, switched to $cand_tag ($cand_delay)."
		elif [ "$cand_tag" = "$origin" ]; then
			clear_record "$group"
			log "Failover" "$group: $selected unavailable, switched back to $origin ($cand_delay)."
		else
			set_record "$group" "$origin" "$cand_tag"
			log "Failover" "$group: $selected unavailable, switched to $cand_tag ($cand_delay)."
		fi
		return 0
	fi
	return 1
}

main() {
	local enabled interval retries
	local prev cur g

	while :; do
		config_load gg
		config_get_bool enabled "failover" "enabled" 1
		config_get interval "failover" "interval" 30
		config_get retries "failover" "retries" 2

		case "$interval" in ''|*[!0-9]*) interval=30 ;; esac
		[ "$interval" -lt 10 ] && interval=10
		case "$retries" in ''|*[!0-9]*) retries=2 ;; esac
		[ "$retries" -lt 1 ] && retries=1

		if [ "$enabled" != 1 ]; then
			rm -f "$STATE_FILE"
			sleep 15
			continue
		fi

		read_api
		if [ -z "$api_port" ]; then
			sleep "$interval"
			continue
		fi

		prev=""
		[ -f "$STATE_FILE" ] && prev=$(cat "$STATE_FILE")

		WATCHED=""
		config_list_foreach "failover" "group" append_group
		if [ -z "$WATCHED" ]; then
			# a single string value written before the multi select existed
			local single
			config_get single "failover" "group" ""
			[ -n "$single" ] && WATCHED="$single
"
		fi

		if [ -n "$WATCHED" ]; then
			printf '%s' "$WATCHED" > "$GROUPS_FILE"
		else
			api_call group list |
				awk -F'\t' '$2 == "selector" { print $1 }' > "$GROUPS_FILE"
		fi

		cur=""
		while IFS= read -r g; do
			[ -n "$g" ] || continue
			check_group "$g" "$retries" "$prev" || cur="${cur}${g}
"
		done < "$GROUPS_FILE"

		printf '%s' "$cur" > "$STATE_FILE"
		sleep "$interval"
	done
}

main
