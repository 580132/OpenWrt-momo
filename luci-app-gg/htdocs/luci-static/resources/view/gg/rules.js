'use strict';
'require view';
'require fs';
'require ui';
'require tools.gg as gg';

const RULES_DIR = '/etc/gg/rules';
const DEFAULT_VERSION = 3;

function validName(name) {
    return /^[A-Za-z0-9][A-Za-z0-9_.-]*\.json$/.test(name);
}

function showError(error) {
    ui.addNotification(null, E('p', String(error?.message ?? error)), 'danger');
}

function unsupportedError() {
    return new Error(_('This file has a structure the list editor cannot represent, so it is not overwritten.'));
}

// sing-box source rule sets keep their entries in rules[].domain_suffix. Only
// a flat list of domain suffixes is representable here; refuse anything else
// instead of silently dropping fields on save.
function parseRuleFile(text) {
    let doc;
    try {
        doc = JSON.parse(text);
    } catch (error) {
        throw new Error(_('Invalid JSON: ') + error.message);
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
        throw unsupportedError();
    }
    let version = DEFAULT_VERSION;
    const entries = [];
    for (const key in doc) {
        if (key === 'version') {
            if (typeof doc.version !== 'number') {
                throw unsupportedError();
            }
            version = doc.version;
        } else if (key === 'rules') {
            if (!Array.isArray(doc.rules)) {
                throw unsupportedError();
            }
            for (const rule of doc.rules) {
                if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
                    throw unsupportedError();
                }
                for (const option in rule) {
                    if (option !== 'domain_suffix') {
                        throw unsupportedError();
                    }
                }
                if (rule.domain_suffix == null) {
                    continue;
                }
                if (!Array.isArray(rule.domain_suffix) ||
                    rule.domain_suffix.some(function (value) { return typeof value !== 'string'; })) {
                    throw unsupportedError();
                }
                for (const value of rule.domain_suffix) {
                    entries.push(value);
                }
            }
        } else {
            throw unsupportedError();
        }
    }
    return { version: version, entries: entries };
}

function buildRuleFile(version, entries) {
    return JSON.stringify({
        version: version,
        rules: [{ domain_suffix: entries }]
    }, null, 2) + '\n';
}

return view.extend({
    load: function () {
        return gg.getPaths().then(function (paths) {
            return Promise.all([paths.rules_dir, fs.list(paths.rules_dir)]);
        });
    },

    render: function (data) {
        if (data[0] !== RULES_DIR) {
            throw new Error(_('Rule directory is unavailable.'));
        }

        const selector = E('select', { 'class': 'cbi-input-select' });
        const nameInput = E('input', {
            'class': 'cbi-input-text',
            'type': 'text',
            'placeholder': 'example.json'
        });
        const listBody = E('tbody', { 'class': 'tbody cbi-section-table-tbody' });

        let files = [];
        let selected = '';
        let entries = [];
        let version = DEFAULT_VERSION;
        let unsupported = false;
        let opening = 0;

        function setFiles(list) {
            files = list.filter(function (entry) {
                return entry.type === 'file' && validName(entry.name);
            }).map(function (entry) { return entry.name; }).sort();
            selector.replaceChildren(E('option', { 'value': '' }, _('Choose File')));
            for (const file of files) {
                selector.appendChild(E('option', { 'value': file }, file));
            }
            if (!files.includes(selected)) {
                selected = '';
            }
            selector.value = selected;
        }

        function renderEntries() {
            listBody.replaceChildren();
            entries.forEach(function (value, index) {
                const input = E('input', { 'class': 'cbi-input-text', 'type': 'text' });
                input.value = value;
                input.addEventListener('input', function () {
                    entries[index] = input.value;
                });
                const removeButton = E('button', {
                    'class': 'cbi-button cbi-button-remove',
                    'type': 'button'
                }, _('Remove'));
                removeButton.addEventListener('click', function () {
                    entries.splice(index, 1);
                    renderEntries();
                });
                listBody.appendChild(E('tr', { 'class': 'tr cbi-section-table-row' }, [
                    E('td', { 'class': 'td cbi-value-field' }, input),
                    E('td', { 'class': 'td', 'style': 'width:1%' }, removeButton)
                ]));
            });
            if (entries.length === 0) {
                listBody.appendChild(E('tr', { 'class': 'tr cbi-section-table-row' },
                    E('td', { 'class': 'td', 'colspan': 2 }, E('em', {}, _('No entries yet.')))));
            }
        }

        function open(name) {
            const current = ++opening;
            selected = '';
            entries = [];
            version = DEFAULT_VERSION;
            unsupported = false;
            nameInput.value = '';
            renderEntries();
            if (!files.includes(name)) {
                selector.value = '';
                return Promise.resolve();
            }
            return fs.lstat(RULES_DIR + '/' + name).then(function (entry) {
                if (entry.type !== 'file') {
                    throw new Error(_('Only regular JSON files can be edited.'));
                }
                return fs.read(RULES_DIR + '/' + name);
            }).then(function (text) {
                if (current !== opening) {
                    return;
                }
                selected = name;
                selector.value = name;
                nameInput.value = name;
                try {
                    const parsed = parseRuleFile(text);
                    version = parsed.version;
                    entries = parsed.entries;
                } catch (error) {
                    unsupported = true;
                    entries = [];
                    showError(error);
                }
                renderEntries();
            });
        }

        function save() {
            const name = nameInput.value.trim();
            if (!validName(name)) {
                throw new Error(_('Use a .json filename containing only letters, numbers, dots, hyphens or underscores.'));
            }
            if (unsupported) {
                throw unsupportedError();
            }
            if (selected && name !== selected) {
                throw new Error(_('To create another file, choose New File first.'));
            }
            if (!selected && files.includes(name)) {
                throw new Error(_('This file already exists. Select it from the list to edit.'));
            }
            const list = [];
            for (const value of entries) {
                const trimmed = String(value).trim();
                if (trimmed) {
                    list.push(trimmed);
                }
            }
            const path = RULES_DIR + '/' + name;
            const content = buildRuleFile(version, list);
            const write = function () {
                return fs.write(path, content).then(function () {
                    return fs.list(RULES_DIR);
                }).then(function (listing) {
                    selected = name;
                    setFiles(listing);
                    nameInput.value = name;
                    return fs.read(path);
                }).then(function (text) {
                    // show what was actually stored
                    try {
                        const parsed = parseRuleFile(text);
                        version = parsed.version;
                        entries = parsed.entries;
                    } catch (error) {
                        entries = list;
                    }
                    renderEntries();
                });
            };
            if (selected) {
                return fs.lstat(path).then(function (entry) {
                    if (entry.type !== 'file') {
                        throw new Error(_('Only regular JSON files can be edited.'));
                    }
                    return write();
                });
            }
            // A stale listing must not overwrite an existing file or symlink.
            return fs.lstat(path).then(function () {
                throw new Error(_('This file already exists. Select it from the list to edit.'));
            }, function (error) {
                if (error.name !== 'NotFoundError') {
                    throw error;
                }
                return write();
            });
        }

        function remove() {
            if (!selected || !files.includes(selected)) {
                throw new Error(_('Choose a rule file to delete.'));
            }
            if (!window.confirm(_('Delete rule file %s?').format(selected))) {
                return Promise.resolve();
            }
            return fs.lstat(RULES_DIR + '/' + selected).then(function (entry) {
                if (entry.type !== 'file') {
                    throw new Error(_('Only regular JSON files can be edited.'));
                }
                return fs.remove(RULES_DIR + '/' + selected);
            }).then(function () {
                return fs.list(RULES_DIR);
            }).then(function (listing) {
                opening++;
                selected = '';
                entries = [];
                unsupported = false;
                nameInput.value = '';
                setFiles(listing);
                renderEntries();
            });
        }

        function action(button, callback) {
            button.disabled = true;
            return Promise.resolve().then(callback).catch(showError).finally(function () {
                button.disabled = false;
            });
        }

        selector.addEventListener('change', function () {
            open(selector.value).catch(showError);
        });

        const newButton = E('button', { 'class': 'cbi-button cbi-button-add', 'type': 'button' }, _('New File'));
        newButton.addEventListener('click', function () {
            opening++;
            selected = '';
            selector.value = '';
            nameInput.value = '';
            entries = [];
            version = DEFAULT_VERSION;
            unsupported = false;
            renderEntries();
            nameInput.focus();
        });

        const deleteButton = E('button', { 'class': 'cbi-button cbi-button-negative', 'type': 'button' }, _('Delete File'));
        deleteButton.addEventListener('click', function () {
            action(deleteButton, remove);
        });

        const addButton = E('button', { 'class': 'cbi-button cbi-button-add', 'type': 'button' }, _('Add Entry'));
        addButton.addEventListener('click', function () {
            if (unsupported) {
                showError(unsupportedError());
                return;
            }
            entries.push('');
            renderEntries();
            const inputs = listBody.querySelectorAll('input');
            if (inputs.length) {
                inputs[inputs.length - 1].focus();
            }
        });

        const saveButton = E('button', { 'class': 'cbi-button cbi-button-apply', 'type': 'button' }, _('Save File'));
        saveButton.addEventListener('click', function () {
            action(saveButton, save);
        });

        setFiles(data[1]);
        renderEntries();
        if (files.length) {
            selector.value = files[0];
            open(files[0]).catch(showError);
        }

        return E('div', { 'class': 'cbi-map' }, [
            E('h2', _('Rule Files')),
            E('div', { 'class': 'cbi-section-descr' },
                _('Edit the domain suffix entries of the rule files in /etc/gg/rules/ as a list. Saving writes the file back and does not reload the service.')),
            E('div', { 'class': 'cbi-section' }, [
                E('div', { 'class': 'cbi-value' }, [
                    E('label', { 'class': 'cbi-value-title' }, _('Choose File')),
                    E('div', { 'class': 'cbi-value-field' }, [selector, ' ', newButton, ' ', deleteButton])
                ]),
                E('div', { 'class': 'cbi-value' }, [
                    E('label', { 'class': 'cbi-value-title' }, _('File Name')),
                    E('div', { 'class': 'cbi-value-field' }, nameInput)
                ]),
                E('table', { 'class': 'table cbi-section-table' }, [
                    E('thead', { 'class': 'thead cbi-section-table-thead' },
                        E('tr', { 'class': 'tr cbi-section-table-titles' }, [
                            E('th', { 'class': 'th cbi-section-table-cell' }, _('Domain Suffix')),
                            E('th', { 'class': 'th cbi-section-table-cell' }, '')
                        ])),
                    listBody
                ]),
                E('div', { 'class': 'cbi-value' }, [
                    E('div', { 'class': 'cbi-value-field' }, addButton)
                ]),
                E('div', { 'class': 'cbi-page-actions' }, [saveButton])
            ])
        ]);
    },

    handleSave: null,
    handleSaveApply: null,
    handleReset: null
});
