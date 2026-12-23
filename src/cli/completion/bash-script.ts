/** The parts of the completion script for bash that are the same for all commands. The text is that of cobra, a library of the original (Apache-2.0). */

/** What comes before the functions for the commands. */
export const BASH_START = `# bash completion for argocd                               -*- shell-script -*-

__argocd_debug()
{
    if [[ -n \${BASH_COMP_DEBUG_FILE:-} ]]; then
        echo "$*" >> "\${BASH_COMP_DEBUG_FILE}"
    fi
}

# Homebrew on Macs have version 1.3 of bash-completion which doesn't include
# _init_completion. This is a very minimal version of that function.
__argocd_init_completion()
{
    COMPREPLY=()
    _get_comp_words_by_ref "$@" cur prev words cword
}

__argocd_index_of_word()
{
    local w word=$1
    shift
    index=0
    for w in "$@"; do
        [[ $w = "$word" ]] && return
        index=$((index+1))
    done
    index=-1
}

__argocd_contains_word()
{
    local w word=$1; shift
    for w in "$@"; do
        [[ $w = "$word" ]] && return
    done
    return 1
}

__argocd_handle_go_custom_completion()
{
    __argocd_debug "\${FUNCNAME[0]}: cur is \${cur}, words[*] is \${words[*]}, #words[@] is \${#words[@]}"

    local shellCompDirectiveError=1
    local shellCompDirectiveNoSpace=2
    local shellCompDirectiveNoFileComp=4
    local shellCompDirectiveFilterFileExt=8
    local shellCompDirectiveFilterDirs=16

    local out requestComp lastParam lastChar comp directive args

    # Prepare the command to request completions for the program.
    # Calling \${words[0]} instead of directly argocd allows handling aliases
    args=("\${words[@]:1}")
    # Disable ActiveHelp which is not supported for bash completion v1
    requestComp="ARGOCD_ACTIVE_HELP=0 \${words[0]} __completeNoDesc \${args[*]}"

    lastParam=\${words[$((\${#words[@]}-1))]}
    lastChar=\${lastParam:$((\${#lastParam}-1)):1}
    __argocd_debug "\${FUNCNAME[0]}: lastParam \${lastParam}, lastChar \${lastChar}"

    if [ -z "\${cur}" ] && [ "\${lastChar}" != "=" ]; then
        # If the last parameter is complete (there is a space following it)
        # We add an extra empty parameter so we can indicate this to the go method.
        __argocd_debug "\${FUNCNAME[0]}: Adding extra empty parameter"
        requestComp="\${requestComp} \\"\\""
    fi

    __argocd_debug "\${FUNCNAME[0]}: calling \${requestComp}"
    # Use eval to handle any environment variables and such
    out=$(eval "\${requestComp}" 2>/dev/null)

    # Extract the directive integer at the very end of the output following a colon (:)
    directive=\${out##*:}
    # Remove the directive
    out=\${out%:*}
    if [ "\${directive}" = "\${out}" ]; then
        # There is not directive specified
        directive=0
    fi
    __argocd_debug "\${FUNCNAME[0]}: the completion directive is: \${directive}"
    __argocd_debug "\${FUNCNAME[0]}: the completions are: \${out}"

    if [ $((directive & shellCompDirectiveError)) -ne 0 ]; then
        # Error code.  No completion.
        __argocd_debug "\${FUNCNAME[0]}: received error from custom completion go code"
        return
    else
        if [ $((directive & shellCompDirectiveNoSpace)) -ne 0 ]; then
            if [[ $(type -t compopt) = "builtin" ]]; then
                __argocd_debug "\${FUNCNAME[0]}: activating no space"
                compopt -o nospace
            fi
        fi
        if [ $((directive & shellCompDirectiveNoFileComp)) -ne 0 ]; then
            if [[ $(type -t compopt) = "builtin" ]]; then
                __argocd_debug "\${FUNCNAME[0]}: activating no file completion"
                compopt +o default
            fi
        fi
    fi

    if [ $((directive & shellCompDirectiveFilterFileExt)) -ne 0 ]; then
        # File extension filtering
        local fullFilter filter filteringCmd
        # Do not use quotes around the $out variable or else newline
        # characters will be kept.
        for filter in \${out}; do
            fullFilter+="$filter|"
        done

        filteringCmd="_filedir $fullFilter"
        __argocd_debug "File filtering command: $filteringCmd"
        $filteringCmd
    elif [ $((directive & shellCompDirectiveFilterDirs)) -ne 0 ]; then
        # File completion for directories only
        local subdir
        # Use printf to strip any trailing newline
        subdir=$(printf "%s" "\${out}")
        if [ -n "$subdir" ]; then
            __argocd_debug "Listing directories in $subdir"
            __argocd_handle_subdirs_in_dir_flag "$subdir"
        else
            __argocd_debug "Listing directories in ."
            _filedir -d
        fi
    else
        while IFS='' read -r comp; do
            COMPREPLY+=("$comp")
        done < <(compgen -W "\${out}" -- "$cur")
    fi
}

__argocd_handle_reply()
{
    __argocd_debug "\${FUNCNAME[0]}"
    local comp
    case $cur in
        -*)
            if [[ $(type -t compopt) = "builtin" ]]; then
                compopt -o nospace
            fi
            local allflags
            if [ \${#must_have_one_flag[@]} -ne 0 ]; then
                allflags=("\${must_have_one_flag[@]}")
            else
                allflags=("\${flags[*]} \${two_word_flags[*]}")
            fi
            while IFS='' read -r comp; do
                COMPREPLY+=("$comp")
            done < <(compgen -W "\${allflags[*]}" -- "$cur")
            if [[ $(type -t compopt) = "builtin" ]]; then
                [[ "\${COMPREPLY[0]}" == *= ]] || compopt +o nospace
            fi

            # complete after --flag=abc
            if [[ $cur == *=* ]]; then
                if [[ $(type -t compopt) = "builtin" ]]; then
                    compopt +o nospace
                fi

                local index flag
                flag="\${cur%=*}"
                __argocd_index_of_word "\${flag}" "\${flags_with_completion[@]}"
                COMPREPLY=()
                if [[ \${index} -ge 0 ]]; then
                    PREFIX=""
                    cur="\${cur#*=}"
                    \${flags_completion[\${index}]}
                    if [ -n "\${ZSH_VERSION:-}" ]; then
                        # zsh completion needs --flag= prefix
                        eval "COMPREPLY=( \\"\\\${COMPREPLY[@]/#/\${flag}=}\\" )"
                    fi
                fi
            fi

            if [[ -z "\${flag_parsing_disabled}" ]]; then
                # If flag parsing is enabled, we have completed the flags and can return.
                # If flag parsing is disabled, we may not know all (or any) of the flags, so we fallthrough
                # to possibly call handle_go_custom_completion.
                return 0;
            fi
            ;;
    esac

    # check if we are handling a flag with special work handling
    local index
    __argocd_index_of_word "\${prev}" "\${flags_with_completion[@]}"
    if [[ \${index} -ge 0 ]]; then
        \${flags_completion[\${index}]}
        return
    fi

    # we are parsing a flag and don't have a special handler, no completion
    if [[ \${cur} != "\${words[cword]}" ]]; then
        return
    fi

    local completions
    completions=("\${commands[@]}")
    if [[ \${#must_have_one_noun[@]} -ne 0 ]]; then
        completions+=("\${must_have_one_noun[@]}")
    elif [[ -n "\${has_completion_function}" ]]; then
        # if a go completion function is provided, defer to that function
        __argocd_handle_go_custom_completion
    fi
    if [[ \${#must_have_one_flag[@]} -ne 0 ]]; then
        completions+=("\${must_have_one_flag[@]}")
    fi
    while IFS='' read -r comp; do
        COMPREPLY+=("$comp")
    done < <(compgen -W "\${completions[*]}" -- "$cur")

    if [[ \${#COMPREPLY[@]} -eq 0 && \${#noun_aliases[@]} -gt 0 && \${#must_have_one_noun[@]} -ne 0 ]]; then
        while IFS='' read -r comp; do
            COMPREPLY+=("$comp")
        done < <(compgen -W "\${noun_aliases[*]}" -- "$cur")
    fi

    if [[ \${#COMPREPLY[@]} -eq 0 ]]; then
        if declare -F __argocd_custom_func >/dev/null; then
            # try command name qualified custom func
            __argocd_custom_func
        else
            # otherwise fall back to unqualified for compatibility
            declare -F __custom_func >/dev/null && __custom_func
        fi
    fi

    # available in bash-completion >= 2, not always present on macOS
    if declare -F __ltrim_colon_completions >/dev/null; then
        __ltrim_colon_completions "$cur"
    fi

    # If there is only 1 completion and it is a flag with an = it will be completed
    # but we don't want a space after the =
    if [[ "\${#COMPREPLY[@]}" -eq "1" ]] && [[ $(type -t compopt) = "builtin" ]] && [[ "\${COMPREPLY[0]}" == --*= ]]; then
       compopt -o nospace
    fi
}

# The arguments should be in the form "ext1|ext2|extn"
__argocd_handle_filename_extension_flag()
{
    local ext="$1"
    _filedir "@(\${ext})"
}

__argocd_handle_subdirs_in_dir_flag()
{
    local dir="$1"
    pushd "\${dir}" >/dev/null 2>&1 && _filedir -d && popd >/dev/null 2>&1 || return
}

__argocd_handle_flag()
{
    __argocd_debug "\${FUNCNAME[0]}: c is $c words[c] is \${words[c]}"

    # if a command required a flag, and we found it, unset must_have_one_flag()
    local flagname=\${words[c]}
    local flagvalue=""
    # if the word contained an =
    if [[ \${words[c]} == *"="* ]]; then
        flagvalue=\${flagname#*=} # take in as flagvalue after the =
        flagname=\${flagname%=*} # strip everything after the =
        flagname="\${flagname}=" # but put the = back
    fi
    __argocd_debug "\${FUNCNAME[0]}: looking for \${flagname}"
    if __argocd_contains_word "\${flagname}" "\${must_have_one_flag[@]}"; then
        must_have_one_flag=()
    fi

    # if you set a flag which only applies to this command, don't show subcommands
    if __argocd_contains_word "\${flagname}" "\${local_nonpersistent_flags[@]}"; then
      commands=()
    fi

    # keep flag value with flagname as flaghash
    # flaghash variable is an associative array which is only supported in bash > 3.
    if [[ -z "\${BASH_VERSION:-}" || "\${BASH_VERSINFO[0]:-}" -gt 3 ]]; then
        if [ -n "\${flagvalue}" ] ; then
            flaghash[\${flagname}]=\${flagvalue}
        elif [ -n "\${words[ $((c+1)) ]}" ] ; then
            flaghash[\${flagname}]=\${words[ $((c+1)) ]}
        else
            flaghash[\${flagname}]="true" # pad "true" for bool flag
        fi
    fi

    # skip the argument to a two word flag
    if [[ \${words[c]} != *"="* ]] && __argocd_contains_word "\${words[c]}" "\${two_word_flags[@]}"; then
        __argocd_debug "\${FUNCNAME[0]}: found a flag \${words[c]}, skip the next argument"
        c=$((c+1))
        # if we are looking for a flags value, don't show commands
        if [[ $c -eq $cword ]]; then
            commands=()
        fi
    fi

    c=$((c+1))

}

__argocd_handle_noun()
{
    __argocd_debug "\${FUNCNAME[0]}: c is $c words[c] is \${words[c]}"

    if __argocd_contains_word "\${words[c]}" "\${must_have_one_noun[@]}"; then
        must_have_one_noun=()
    elif __argocd_contains_word "\${words[c]}" "\${noun_aliases[@]}"; then
        must_have_one_noun=()
    fi

    nouns+=("\${words[c]}")
    c=$((c+1))
}

__argocd_handle_command()
{
    __argocd_debug "\${FUNCNAME[0]}: c is $c words[c] is \${words[c]}"

    local next_command
    if [[ -n \${last_command} ]]; then
        next_command="_\${last_command}_\${words[c]//:/__}"
    else
        if [[ $c -eq 0 ]]; then
            next_command="_argocd_root_command"
        else
            next_command="_\${words[c]//:/__}"
        fi
    fi
    c=$((c+1))
    __argocd_debug "\${FUNCNAME[0]}: looking for \${next_command}"
    declare -F "$next_command" >/dev/null && $next_command
}

__argocd_handle_word()
{
    if [[ $c -ge $cword ]]; then
        __argocd_handle_reply
        return
    fi
    __argocd_debug "\${FUNCNAME[0]}: c is $c words[c] is \${words[c]}"
    if [[ "\${words[c]}" == -* ]]; then
        __argocd_handle_flag
    elif __argocd_contains_word "\${words[c]}" "\${commands[@]}"; then
        __argocd_handle_command
    elif [[ $c -eq 0 ]]; then
        __argocd_handle_command
    elif __argocd_contains_word "\${words[c]}" "\${command_aliases[@]}"; then
        # aliashash variable is an associative array which is only supported in bash > 3.
        if [[ -z "\${BASH_VERSION:-}" || "\${BASH_VERSINFO[0]:-}" -gt 3 ]]; then
            words[c]=\${aliashash[\${words[c]}]}
            __argocd_handle_command
        else
            __argocd_handle_noun
        fi
    else
        __argocd_handle_noun
    fi
    __argocd_handle_word
}


__argocd_list_apps() {
	local -a argocd_out
	if argocd_out=($(argocd app list --output name 2>/dev/null)); then
		COMPREPLY+=( $( compgen -W "\${argocd_out[*]}" -- "$cur" ) )
	fi
}

__argocd_list_app_history() {
	local app=$1
	local -a argocd_out
	if argocd_out=($(argocd app history $app --output id 2>/dev/null)); then
		COMPREPLY+=( $( compgen -W "\${argocd_out[*]}" -- "$cur" ) )
	fi
}

__argocd_app_rollback() {
	local -a command
	for comp_word in "\${COMP_WORDS[@]}"; do
		if [[ $comp_word =~ ^-.*$ ]]; then
			continue
		fi
		command+=($comp_word)
	done

	# fourth arg is app (if present): e.g.- argocd app rollback guestbook
	local app=\${command[3]}
	local id=\${command[4]}
	if [[ -z $app || $app == $cur ]]; then
		__argocd_list_apps
	elif [[ -z $id || $id == $cur ]]; then
		__argocd_list_app_history $app
	fi
}

__argocd_list_servers() {
	local -a argocd_out
	if argocd_out=($(argocd cluster list --output server 2>/dev/null)); then
		COMPREPLY+=( $( compgen -W "\${argocd_out[*]}" -- "$cur" ) )
	fi
}

__argocd_list_repos() {
	local -a argocd_out
	if argocd_out=($(argocd repo list --output url 2>/dev/null)); then
		COMPREPLY+=( $( compgen -W "\${argocd_out[*]}" -- "$cur" ) )
	fi
}

__argocd_list_projects() {
	local -a argocd_out
	if argocd_out=($(argocd proj list --output name 2>/dev/null)); then
		COMPREPLY+=( $( compgen -W "\${argocd_out[*]}" -- "$cur" ) )
	fi
}

__argocd_list_namespaces() {
	local -a argocd_out
	if argocd_out=($(kubectl get namespaces --no-headers 2>/dev/null | cut -f1 -d' ' 2>/dev/null)); then
		COMPREPLY+=( $( compgen -W "\${argocd_out[*]}" -- "$cur" ) )
	fi
}

__argocd_proj_server_namespace() {
	local -a command
	for comp_word in "\${COMP_WORDS[@]}"; do
		if [[ $comp_word =~ ^-.*$ ]]; then
			continue
		fi
		command+=($comp_word)
	done

	# expect something like this: argocd proj add-destination PROJECT SERVER NAMESPACE
	local project=\${command[3]}
	local server=\${command[4]}
	local namespace=\${command[5]}
	if [[ -z $project || $project == $cur ]]; then
		__argocd_list_projects
	elif [[ -z $server || $server == $cur ]]; then
		__argocd_list_servers
	elif [[ -z $namespace || $namespace == $cur ]]; then
		__argocd_list_namespaces
	fi
}

__argocd_list_project_role() {
	local project="$1"
	local -a argocd_out
	if argocd_out=($(argocd proj role list "$project" --output=name 2>/dev/null)); then
		COMPREPLY+=( $( compgen -W "\${argocd_out[*]}" -- "$cur" ) )
	fi
}

__argocd_proj_role(){
	local -a command
	for comp_word in "\${COMP_WORDS[@]}"; do
		if [[ $comp_word =~ ^-.*$ ]]; then
			continue
		fi
		command+=($comp_word)
	done

	# expect something like this: argocd proj role add-policy PROJECT ROLE-NAME
	local project=\${command[4]}
	local role=\${command[5]}
	if [[ -z $project || $project == $cur ]]; then
		__argocd_list_projects
	elif [[ -z $role || $role == $cur ]]; then
		__argocd_list_project_role $project
	fi
}

__argocd_custom_func() {
	case \${last_command} in
		argocd_app_delete | \\
		argocd_app_diff | \\
		argocd_app_edit | \\
		argocd_app_get | \\
		argocd_app_history | \\
		argocd_app_manifests | \\
		argocd_app_patch-resource | \\
		argocd_app_set | \\
		argocd_app_sync | \\
		argocd_app_terminate-op | \\
		argocd_app_unset | \\
		argocd_app_wait | \\
		argocd_app_create)
			__argocd_list_apps
			return
			;;
		argocd_app_rollback)
			__argocd_app_rollback
			return
			;;
		argocd_cluster_get | \\
		argocd_cluster_rm | \\
		argocd_cluster_set | \\
		argocd_login | \\
		argocd_cluster_add)
			__argocd_list_servers
			return
			;;
		argocd_repo_rm | \\
		argocd_repo_add)
			__argocd_list_repos
			return
			;;
		argocd_proj_add-destination | \\
		argocd_proj_remove-destination)
			__argocd_proj_server_namespace
			return
			;;
		argocd_proj_add-source | \\
		argocd_proj_remove-source | \\
		argocd_proj_allow-cluster-resource | \\
		argocd_proj_allow-namespace-resource | \\
		argocd_proj_deny-cluster-resource | \\
		argocd_proj_deny-namespace-resource | \\
		argocd_proj_delete | \\
		argocd_proj_edit | \\
		argocd_proj_get | \\
		argocd_proj_set | \\
		argocd_proj_role_list)
			__argocd_list_projects
			return
			;;
		argocd_proj_role_remove-policy | \\
		argocd_proj_role_add-policy | \\
		argocd_proj_role_create | \\
		argocd_proj_role_delete | \\
		argocd_proj_role_get | \\
		argocd_proj_role_create-token | \\
		argocd_proj_role_delete-token)
			__argocd_proj_role
			return
			;;
		*)
			;;
	esac
}
	
`;

/** What comes after them. */
export const BASH_END = `__start_argocd()
{
    local cur prev words cword split
    declare -A flaghash 2>/dev/null || :
    declare -A aliashash 2>/dev/null || :
    if declare -F _init_completion >/dev/null 2>&1; then
        _init_completion -s || return
    else
        __argocd_init_completion -n "=" || return
    fi

    local c=0
    local flag_parsing_disabled=
    local flags=()
    local two_word_flags=()
    local local_nonpersistent_flags=()
    local flags_with_completion=()
    local flags_completion=()
    local commands=("argocd")
    local command_aliases=()
    local must_have_one_flag=()
    local must_have_one_noun=()
    local has_completion_function=""
    local last_command=""
    local nouns=()
    local noun_aliases=()

    __argocd_handle_word
}

if [[ $(type -t compopt) = "builtin" ]]; then
    complete -o default -F __start_argocd argocd
else
    complete -o default -o nospace -F __start_argocd argocd
fi

# ex: ts=4 sw=4 et filetype=sh
`;
