'use strict';
'require view';
'require fs';
'require ui';
'require tools.gg as gg';

function validName(name) {
    return /^[A-Za-z0-9][A-Za-z0-9_.-]*\.json$/.test(name);
}

function showError(error) {
    ui.addNotification(null, E('p', String(error?.message ?? error)), 'danger');
}

return view.extend({
    load: function () {
        return gg.getPaths().then(function (paths) {
            return Promise.all([paths.rules_dir, fs.list(paths.rules_dir)]);
        });
    },

    render: function (data) {
        const RULES_DIR = data[0];
        if (RULES_DIR !== '/etc/gg/rules') {
            throw new Error(_('Rule directory is unavailable.'));
        }
        const entries = data[1];
        const selector = E('select', { 'class': 'cbi-input-select' });
        const nameInput = E('input', {
            'class': 'cbi-input-text',
            'placeholder': 'example.json',
            'type': 'text'
        });
        const editor = E('textarea', {
            'class': 'cbi-input-textarea',
            'rows': 25,
            'style': 'width: 100%; font-family: monospace; box-sizing: border-box;'
        });
        let files = [];
        let selected = '';
        let opening = 0;

        function setFiles(list, preferred) {
            files = list.filter(function (entry) {
                return entry.type === 'file' && validName(entry.name);
            }).map(function (entry) { return entry.name; }).sort();
            selector.replaceChildren(E('option', { 'value': '' }, _('Choose File')));
            for (const file of files) {
                selector.appendChild(E('option', { 'value': file }, file));
            }
            selector.value = files.includes(preferred) ? preferred : '';
            selected = selector.value;
            nameInput.value = selected;
            if (!selected) {
                editor.value = '';
            }
        }

        function refresh(preferred) {
            return fs.list(RULES_DIR).then(function (list) {
                setFiles(list, preferred);
            });
        }

        function open(name) {
            const current = ++opening;
            selected = '';
            nameInput.value = '';
            editor.value = '';
            if (!files.includes(name)) {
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
                nameInput.value = name;
                editor.value = text;
            });
        }

        function save() {
            const name = nameInput.value.trim();
            if (!validName(name)) {
                throw new Error(_('Use a .json filename containing only letters, numbers, dots, hyphens or underscores.'));
            }
            if (selected && name !== selected) {
                throw new Error(_('To create another file, choose New File first.'));
            }
            if (!selected && files.includes(name)) {
                throw new Error(_('This file already exists. Select it from the list to edit.'));
            }
            try {
                JSON.parse(editor.value);
            } catch (error) {
                throw new Error(_('Invalid JSON: ') + error.message);
            }
            const path = RULES_DIR + '/' + name;
            const content = editor.value;
            const write = function () {
                return fs.write(path, content).then(function () {
                    return refresh(name);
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
                return refresh('');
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
            editor.value = '{\n  \n}\n';
            nameInput.focus();
        });

        const saveButton = E('button', { 'class': 'cbi-button cbi-button-apply', 'type': 'button' }, _('Save File'));
        saveButton.addEventListener('click', function () {
            action(saveButton, save);
        });

        const deleteButton = E('button', { 'class': 'cbi-button cbi-button-negative', 'type': 'button' }, _('Delete File'));
        deleteButton.addEventListener('click', function () {
            action(deleteButton, remove);
        });

        setFiles(entries, '');
        return E('div', { 'class': 'cbi-map' }, [
            E('h2', _('Rule Files')),
            E('div', { 'class': 'cbi-section-descr' },
                _('Edit JSON files in /etc/gg/rules/. Reference them from your sing-box configuration. Saving does not reload the service.')),
            E('div', { 'class': 'cbi-section' }, [
                E('div', { 'class': 'cbi-value' }, [
                    E('label', { 'class': 'cbi-value-title' }, _('Choose File')),
                    E('div', { 'class': 'cbi-value-field' }, [selector, ' ', newButton])
                ]),
                E('div', { 'class': 'cbi-value' }, [
                    E('label', { 'class': 'cbi-value-title' }, _('File Name')),
                    E('div', { 'class': 'cbi-value-field' }, nameInput)
                ]),
                editor,
                E('div', { 'class': 'cbi-page-actions' }, [saveButton, ' ', deleteButton])
            ])
        ]);
    },

    handleSave: null,
    handleSaveApply: null,
    handleReset: null
});
