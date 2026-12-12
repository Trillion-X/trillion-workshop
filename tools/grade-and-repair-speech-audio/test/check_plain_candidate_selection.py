"""Regression cases for the existing repair selector, with only media I/O stood in.

The chooser and quality rules are loaded from the source under test. Candidate
readings stand in for model/FFmpeg work; no personal media or provider is used.
"""
import ast
import contextlib
import copy
import importlib.util
import io
import os
from pathlib import Path
import unittest

HERE = Path(__file__).resolve().parent
SOURCE = Path(os.environ.get('GRADE_REPAIR_SOURCE', str(HERE.parent/'do-work/grade_and_repair_speech.py')))
RULES = Path(os.environ.get('GRADE_RULES_SOURCE', str(HERE.parent/'read-data/grade_rules.py')))
spec = importlib.util.spec_from_file_location('original_grade_rules', RULES)
rules = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rules)
tree = ast.parse(SOURCE.read_text(), filename=str(SOURCE))
node = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == 'choose')
chooser_code = compile(ast.Module(body=[node], type_ignores=[]), str(SOURCE), 'exec')

SETTINGS = {
    'background': {'bak_min':4, 'ovrl_hard_min':2.5}, 'snr_db_min':32,
    'snr_db_hard_min':26, 'hum_prominence_db_max':15,
    'hum_applies_when_snr_below':36, 'room_tail_min_samples':3,
    'room_tail_db_max':-10, 'rumble_share_max':0.5,
    'rumble_applies_when_noise_floor_above_dbfs':-50,
    'clip_fraction_max':0.001, 'true_peak_db_max':-1,
    'lufs_min':-28, 'lufs_max':-9, 'words_uncertain_errors':3,
}

def candidate(name, original_errors=0, transcript_errors=0, bak=4.1, ovrl=3.4, lufs=-18):
    return {'wav':name+'.wav', 'vs_original':original_errors,
            'vs_transcript':transcript_errors,
            'measure':{'snr_db':50, 'noise_floor_dbfs':-65,
                       'hum_prominence_db':5, 'hum_hz':60,
                       'tail_samples':0, 'room_tail_db':None,
                       'lf_noise_share':0.1, 'clip_fraction':0,
                       'true_peak_db':-1.5, 'lufs':lufs,
                       'dnsmos':{'sig':3.5,'bak':bak,'ovrl':ovrl}}}

def run_selection(default, plain, reasons=None, source_errors=0):
    calls=[]
    def read_candidates(sid, unique, state, work, settings, with_dfn, plain=False):
        calls.append(plain)
        return copy.deepcopy(plain_candidates if plain else default), source_errors
    plain_candidates=plain
    scope={'grade_rules':rules,'candidates':read_candidates}
    exec(chooser_code, scope)
    state={'reasons':reasons if reasons is not None else ['noise: background requires repair']}
    with contextlib.redirect_stdout(io.StringIO()):
        result=scope['choose']('clip', {}, state, 'unused', SETTINGS, True)
    return result,calls

class PlainCandidateSelection(unittest.TestCase):
    def test_word_loss_alone_tries_existing_plain_repair(self):
        r,calls=run_selection({'dfn':candidate('dfn',1,1), 'original':candidate('original',1,1)},
                              {'dfn-plain':candidate('dfn-plain')})
        self.assertEqual(calls,[False,True])
        self.assertEqual(r['remaster_choice'],'dfn-plain')
        self.assertEqual(r['regrade_reasons'],[])
        self.assertEqual(r['final_wav'],'dfn-plain.wav')

    def test_clean_word_preserving_result_needs_no_extra_model_read(self):
        r,calls=run_selection({'dfn':candidate('dfn')}, {'dfn-plain':candidate('dfn-plain')})
        self.assertEqual(calls,[False])
        self.assertEqual(r['remaster_choice'],'dfn')

    def test_acoustic_fault_still_tries_plain_repair(self):
        r,calls=run_selection({'dfn':candidate('dfn',bak=3.8)}, {'dfn-plain':candidate('dfn-plain')})
        self.assertEqual(calls,[False,True])
        self.assertEqual(r['remaster_choice'],'dfn-plain')

    def test_loudness_only_never_requests_missing_denoiser_files(self):
        r,calls=run_selection({'level':candidate('level',1,1)}, {}, reasons=['loudness: too quiet'])
        self.assertEqual(calls,[False])
        self.assertEqual(r['remaster_choice'],'level')
        self.assertTrue(any(x.startswith('read:') for x in r['regrade_reasons']))

    def test_no_word_preserving_candidate_keeps_original_and_warning(self):
        r,calls=run_selection({'dfn':candidate('dfn',2,2),'original':candidate('original',1,1)},
                              {'dfn-plain':candidate('dfn-plain',1,1)})
        self.assertEqual(calls,[False,True])
        self.assertEqual(r['remaster_choice'],'original')
        self.assertEqual(r['treatment'],'level only')
        self.assertTrue(any(x.startswith('read:') for x in r['regrade_reasons']))

    def test_existing_original_or_transcript_word_contract_is_unchanged(self):
        r,calls=run_selection({'dfn':candidate('dfn',0,2)}, {'dfn-plain':candidate('dfn-plain')})
        self.assertEqual(calls,[False])
        self.assertEqual(r['remaster_choice'],'dfn')

    def test_remaining_hard_fault_still_requires_clone(self):
        r,calls=run_selection({'dfn':candidate('dfn',ovrl=2.0)},
                              {'dfn-plain':candidate('dfn-plain',ovrl=2.2)})
        self.assertEqual(calls,[False,True])
        self.assertEqual(r['grade'],'clone')
        self.assertEqual(r['treatment'],'needs-clone')
        self.assertIsNone(r['final_wav'])

if __name__=='__main__':
    unittest.main(verbosity=2)
